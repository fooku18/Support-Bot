package app

import (
	"context"
	"log/slog"

	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func toolbox(store *settings.Store, guard *access.Guard, log *slog.Logger) *tool.Toolbox {
	return &tool.Toolbox{
		Settings: store,
		Log:      log,
		Kinds: []tool.Integration{
			slacktool.Integration(guard),
		},
	}
}

func offer(box *tool.Toolbox) run.Offer {
	return func(ctx context.Context, r run.Run, _ settings.Channel, history []llm.Message) (tool.Offered, error) {
		return box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, history)
	}
}
