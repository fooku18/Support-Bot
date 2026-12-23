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
	"lumi/internal/progress"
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
	board := progress.New(t.Context(), h.DB, h.Guard, h.Log)
	for kind, may := range map[string]bool{run.Mention: true, run.Reply: true, run.Alert: true, run.AgainOther: true, run.FollowUp: true, run.Schedule: false, run.Webhook: false, run.Repair: false, run.Comment: false} {
		thread := "1.0"
		if kind == run.Schedule || kind == run.Webhook {
			thread = ""
		}
		offered, err := offers(offer(box, board, slacktool.NewActions(h.Clock.Now), h.Timer, tool.Tool{}), without)(t.Context(), run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: rig.Channel, ThreadTS: thread, Kind: kind}, settings.Channel{})
		h.Must(err)
		has := func(name string) bool {
			return slices.ContainsFunc(offered.Tools, func(t tool.Tool) bool { return t.Name == name })
		}
		if has(web.Fetch) != may || (offered.Searches == 1) != may || has("execute_typescript") {
			t.Errorf("%s: reads pages %t, searches %d, a script %t", kind, has(web.Fetch), offered.Searches, has("execute_typescript"))
		}
	}
}

func offeredTo(t *testing.T, kind string) (tool.Offered, *progress.Board, error) {
	log := slog.New(slog.DiscardHandler)
	board := progress.New(t.Context(), nil, nil, log)
	box := &tool.Toolbox{Kinds: integrations(Config{}, nil, &llm.Catalog{}, slacktool.Slack{Log: log}), Own: own(board), Log: log}
	offered, err := offer(box, board, nil, nil, tool.Tool{})(t.Context(), run.Run{Kind: kind}, settings.Channel{})
	return offered, board, err
}

func TestACommentReachesNoService(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MEN-3")
	offered, _, err := offeredTo(t, run.Comment)
	if err != nil || len(offered.Tools) != 0 {
		t.Errorf("a comment gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}

func TestARepairReachesNoService(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-16")
	offered, board, err := offeredTo(t, run.Repair)
	if err != nil || len(offered.Tools) != 1 || offered.Tools[0].Name != board.Tool().Name {
		t.Errorf("a repair gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}
