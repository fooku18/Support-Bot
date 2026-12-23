package app

import (
	"log/slog"
	"testing"

	"lumi/internal/integrations/slacktool"
	"lumi/internal/spec"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	spec.Covers(t, "CMD-11")
	for _, k := range kinds(toolbox(slacktool.Slack{Log: slog.New(slog.DiscardHandler)}, nil)) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
	}
}
