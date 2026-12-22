package app

import (
	"context"

	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func offer(guard *access.Guard) run.Offer {
	all := []tool.Tool{slacktool.User(guard)}
	return func(context.Context, run.Run, settings.Channel, []llm.Message) ([]tool.Tool, error) { return all, nil }
}
