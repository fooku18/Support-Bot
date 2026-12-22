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

func connections(store *settings.Store, guard *access.Guard, log *slog.Logger) *tool.Connections {
	return &tool.Connections{Settings: store, Log: log, Kinds: []tool.Integration{
		slacktool.Integration(guard),
	}}
}

func offer(c *tool.Connections, own ...tool.Tool) run.Offer {
	return func(ctx context.Context, r run.Run, _ settings.Channel, history []llm.Message) (tool.Offered, error) {
		assigned, notice, err := c.Tools(ctx, r.TeamID, r.ChannelID, r.ID)
		if err != nil {
			return tool.Offered{}, err
		}
		offered := tool.Discover(append(own[:len(own):len(own)], assigned...), history)
		if notice != "" {
			offered.System = append(offered.System, notice)
		}
		return offered, nil
	}
}
