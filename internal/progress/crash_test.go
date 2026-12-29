package progress_test

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func TestACrashOfTheStatusLineEndsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-9")
	var out bytes.Buffer
	board := progress.New(context.Background(), nil, nil, slog.New(slog.NewTextHandler(&out, nil)))
	board.Working(t.Context(), run.Run{ID: "one"})
	board.Wait()
	if n := strings.Count(out.String(), "showing the progress of a run crashed"); n != 1 {
		t.Fatalf("%d crashes in the log, want 1:\n%s", n, out.String())
	}
}
