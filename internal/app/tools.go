package app

import (
	"context"

	"lumi/internal/access"
	"lumi/internal/integrations/chart"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func offer(guard *access.Guard, board *progress.Board) run.Offer {
	all := []tool.Tool{slacktool.User(guard), chart.Tool(), board.Tool()}
	return func(context.Context, run.Run, settings.Channel, []llm.Message) ([]tool.Tool, error) { return all, nil }
}
