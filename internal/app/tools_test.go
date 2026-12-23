package app

import (
	"log/slog"
	"testing"

	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	spec.Covers(t, "CMD-11")
	for _, k := range kinds(toolbox(nil, nil, nil, slog.New(slog.DiscardHandler))) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
	}
}

func TestARepairReachesNoService(t *testing.T) {
	spec.Covers(t, "WCH-16")
	log := slog.New(slog.DiscardHandler)
	board := progress.New(t.Context(), nil, nil, log)
	offered, err := offer(toolbox(nil, nil, board, log), board)(t.Context(), run.Run{Kind: run.Repair}, settings.Channel{})
	if err != nil || len(offered.Tools) != 1 || offered.Tools[0].Name != board.Tool().Name {
		t.Errorf("a repair gets %d tools beside the sandbox (%v)", len(offered.Tools), err)
	}
}
