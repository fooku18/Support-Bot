package app

import (
	"context"
	"log/slog"
	"slices"
	"testing"

	"lumi/internal/integrations/slacktool"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	spec.Covers(t, "CMD-11")
	for _, k := range described(integrations(slacktool.Slack{Log: slog.New(slog.DiscardHandler)})) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
		if k.About == "" {
			t.Errorf("the settings pages cannot say what %q does", k.Name)
		}
	}
}

func TestToolsStayInReachBesideTheOthers(t *testing.T) {
	spec.Covers(t, "SLT-9")
	one := func(name string) run.Offer {
		return func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
			return tool.Offered{Tools: []tool.Tool{{Spec: tool.Spec{Name: name}}}, System: []string{name}, InReach: []string{name}}, nil
		}
	}
	all, err := offers(one(slacktool.Search), one("other"))(t.Context(), run.Run{}, settings.Channel{})
	if err != nil || len(all.Tools) != 2 || len(all.System) != 2 || !slices.Equal(all.InReach, []string{slacktool.Search, "other"}) {
		t.Errorf("offered: %+v (%v)", all, err)
	}
}

func offeredTo(t *testing.T, kind string) (tool.Offered, *progress.Board, error) {
	log := slog.New(slog.DiscardHandler)
	board := progress.New(t.Context(), nil, nil, log)
	box := &tool.Toolbox{Kinds: integrations(slacktool.Slack{Log: log}), Own: own(board), Log: log}
	offered, err := offer(box, board, nil, nil, tool.Tool{})(t.Context(), run.Run{Kind: kind}, settings.Channel{})
	return offered, board, err
}

func TestACommentReachesNoService(t *testing.T) {
	spec.Covers(t, "MEN-3")
	offered, _, err := offeredTo(t, run.Comment)
	if err != nil || len(offered.Tools) != 0 {
		t.Errorf("a comment gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}

func TestARepairReachesNoService(t *testing.T) {
	spec.Covers(t, "WCH-16")
	offered, board, err := offeredTo(t, run.Repair)
	if err != nil || len(offered.Tools) != 1 || offered.Tools[0].Name != board.Tool().Name {
		t.Errorf("a repair gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}
