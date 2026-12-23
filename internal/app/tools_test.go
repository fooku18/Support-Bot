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
	for _, k := range kinds(toolbox(slacktool.Slack{Log: slog.New(slog.DiscardHandler)}, nil)) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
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

func TestACommentReachesNoService(t *testing.T) {
	spec.Covers(t, "MEN-3")
	log := slog.New(slog.DiscardHandler)
	board := progress.New(t.Context(), nil, nil, log)
	offered, err := offer(toolbox(slacktool.Slack{Log: log}, board), board, nil, nil, tool.Tool{})(t.Context(), run.Run{Kind: run.Comment}, settings.Channel{})
	if err != nil || len(offered.Tools) != 0 {
		t.Errorf("a comment gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}

func TestARepairReachesNoService(t *testing.T) {
	spec.Covers(t, "WCH-16")
	log := slog.New(slog.DiscardHandler)
	board := progress.New(t.Context(), nil, nil, log)
	offered, err := offer(toolbox(slacktool.Slack{Log: log}, board), board, nil, nil, tool.Tool{})(t.Context(), run.Run{Kind: run.Repair}, settings.Channel{})
	if err != nil || len(offered.Tools) != 1 || offered.Tools[0].Name != board.Tool().Name {
		t.Errorf("a repair gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}
