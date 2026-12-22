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
	"lumi/internal/trigger"
)

func toolbox(store *settings.Store, guard *access.Guard, board *progress.Board, log *slog.Logger) *tool.Toolbox {
	return &tool.Toolbox{
		Settings: store,
		Log:      log,
		Kinds: []tool.Integration{
			slacktool.Integration(guard),
			gitlabtool.Integration(httpClient()),
			atlassian.Integration(httpClient()),
			datadog.Integration(httpClient()),
			cloudflare.Integration(httpClient()),
			opsgenie.Integration(httpClient()),
			optimizely.Integration(httpClient()),
			codemode.Integration(log),
		},
		Own: []tool.Tool{board.Tool(), chart.Tool()},
	}
}

func kinds(box *tool.Toolbox) []settings.Kind {
	out := make([]settings.Kind, len(box.Kinds))
	for i, k := range box.Kinds {
		out[i] = k.Kind
	}
	return out
}

func offer(box *tool.Toolbox, timer *trigger.Scheduler, share tool.Tool) run.Offer {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
		if r.Unattended() {
			return box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, func(t tool.Tool) bool { return t.Name == progress.Checklist })
		}
		offered, err := box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, nil)
		offered.Tools = append(offered.Tools, timer.Tools()...)
		if channel.CrossPost {
			offered.Tools = append(offered.Tools, share)
		}
		return offered, err
	}
}
