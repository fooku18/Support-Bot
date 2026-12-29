package run_test

import (
	"context"
	"slices"
	"testing"

	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func TestARunKnowsThatTheOneBeforeStopped(t *testing.T) {
	t.Parallel()
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return text("")
		}
		return text("done")
	})
	var after []bool
	b.part.Offer = func(_ context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
		after = append(after, r.AfterStop())
		return tool.Offered{}, nil
	}
	e, stop := b.engine()
	first := b.ask(e, "go")
	b.answers(first, 1)
	b.answers(b.follow(e, first, "go on"), 2)
	b.answers(b.follow(e, first, "and more"), 3)
	stop()
	if !slices.Equal(after, []bool{false, true, false}) {
		t.Errorf("after a stop: %v", after)
	}
}
