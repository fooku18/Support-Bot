package app

import (
	"context"
	"log/slog"
	"slices"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/codemode"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/integrations/web"
	"lumi/internal/llm"
	"lumi/internal/pagereader"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-11")
	for _, k := range described(integrations(Config{}, nil, &llm.Catalog{}, slacktool.Slack{Log: slog.New(slog.DiscardHandler)})) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
		if k.About == "" {
			t.Errorf("the settings pages cannot say what %q does", k.Name)
		}
	}
}

func TestSchedulesAndWebhooksStayOffTheWeb(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-6")
	h := house.New(t)
	box := &tool.Toolbox{Settings: h.Settings, Log: h.Log, Kinds: []tool.Integration{
		web.Reading(web.Pages{Reader: &pagereader.Reader{}, DB: h.DB}), web.Searching(true), codemode.Integration(h.Log),
	}}
	for _, k := range box.Kinds {
		c, err := rig.Connect(t.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{k.Name: c.ID})
		h.Must(err)
	}
	h.Mention(rig.Requester, "", "Hello.")
	h.Idle()
	var id string
	h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs").Scan(&id))
	without := func(context.Context, run.Run, settings.Channel) (tool.Offered, error) { return tool.Offered{}, nil }
	for kind, thread := range map[string]string{run.Mention: "1.0", run.Reply: "1.0", run.Alert: "1.0", run.AgainOther: "1.0", run.FollowUp: "1.0", run.Schedule: "", run.Webhook: ""} {
		offered, err := offers(offer(box, slacktool.NewActions(h.Clock.Now), h.Timer, tool.Tool{}), without)(t.Context(), run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: rig.Channel, ThreadTS: thread, Kind: kind}, settings.Channel{})
		h.Must(err)
		has := func(name string) bool {
			return slices.ContainsFunc(offered.Tools, func(t tool.Tool) bool { return t.Name == name })
		}
		if may := thread != ""; has(web.Fetch) != may || (offered.Searches == 1) != may || has("execute_typescript") {
			t.Errorf("%s: reads pages %t, searches %d, a script %t", kind, has(web.Fetch), offered.Searches, has("execute_typescript"))
		}
	}
}
