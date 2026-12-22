package app

import (
	"context"
	"log/slog"

	"lumi/internal/access"
	"lumi/internal/codemode"
	"lumi/internal/integrations/atlassian"
	"lumi/internal/integrations/chart"
	"lumi/internal/integrations/cloudflare"
	"lumi/internal/integrations/datadog"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/integrations/opsgenie"
	"lumi/internal/integrations/optimizely"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func integrations(guard *access.Guard, log *slog.Logger) []tool.Integration {
	return []tool.Integration{
		slacktool.Integration(guard),
		gitlabtool.Integration(httpClient()),
		atlassian.Integration(httpClient()),
		datadog.Integration(httpClient()),
		cloudflare.Integration(httpClient()),
		opsgenie.Integration(httpClient()),
		optimizely.Integration(httpClient()),
		codemode.Integration(log),
	}
}

func own(board *progress.Board) []tool.Tool {
	return []tool.Tool{board.Tool(), chart.Tool()}
}

func kinds(box *tool.Toolbox) []settings.Kind {
	out := make([]settings.Kind, len(box.Kinds))
	for i, k := range box.Kinds {
		out[i] = k.Kind
	}
	return out
}

func offer(box *tool.Toolbox) run.Offer {
	return func(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
		return box.Offer(ctx, r.TeamID, r.ChannelID, r.ID)
	}
}
