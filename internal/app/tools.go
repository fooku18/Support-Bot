package app

import (
	"context"
	"log/slog"

	"lumi/internal/access"
	"lumi/internal/integrations/chart"
	"lumi/internal/integrations/cloudflare"
	"lumi/internal/integrations/datadog"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func toolbox(store *settings.Store, guard *access.Guard, board *progress.Board, log *slog.Logger) *tool.Toolbox {
	return &tool.Toolbox{
		Settings: store,
		Log:      log,
		Kinds: []tool.Integration{
			slacktool.Integration(guard),
			datadog.Integration(httpClient()),
			cloudflare.Integration(httpClient()),
		},
		Own: []tool.Tool{board.Tool(), chart.Tool()},
	}
}

func offer(box *tool.Toolbox) run.Offer {
	return func(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
		return box.Offer(ctx, r.TeamID, r.ChannelID, r.ID)
	}
}
