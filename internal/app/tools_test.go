package app

import (
	"log/slog"
	"testing"

	"lumi/internal/spec"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-11")
	for _, k := range kinds(toolbox(nil, nil, nil, slog.New(slog.DiscardHandler))) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
	}
}
