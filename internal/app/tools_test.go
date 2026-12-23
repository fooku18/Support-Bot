package app

import (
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

func TestNobodyAskedSoNothingIsLookedUpOnTheWeb(t *testing.T) {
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
	for kind, asked := range map[string]bool{run.Mention: true, run.Reply: true, run.FollowUp: false, run.Schedule: false, run.Webhook: false} {
		offered, err := offer(box, slacktool.NewActions(h.Clock.Now), h.Timer, tool.Tool{})(t.Context(), run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Kind: kind}, settings.Channel{})
		h.Must(err)
		has := func(name string) bool {
			return slices.ContainsFunc(offered.Tools, func(t tool.Tool) bool { return t.Name == name })
		}
		if has(web.Fetch) != asked || (offered.Searches == 1) != asked || has("execute_typescript") {
			t.Errorf("%s: reads pages %t, searches %d, a script %t", kind, has(web.Fetch), offered.Searches, has("execute_typescript"))
		}
	}
}
