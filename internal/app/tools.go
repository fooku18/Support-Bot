package app

import (
	"context"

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

func toolbox(slack slacktool.Slack, board *progress.Board) *tool.Toolbox {
	log := slack.Log
	return &tool.Toolbox{
		Settings: slack.Settings,
		Log:      log,
		Kinds: []tool.Integration{
			slacktool.Integration(slack),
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

func leftOut(r run.Run, searches *slacktool.Actions) tool.Without {
	return func(t tool.Tool) bool {
		switch t.Name {
		case progress.Checklist:
			return r.Unattended()
		case slacktool.Search:
			return r.Unattended() || !searches.Allow(r.Subject())
		case slacktool.Link, slacktool.Threads:
			return r.InChannel()
		}
		return false
	}
}

func offer(box *tool.Toolbox, board *progress.Board, searches *slacktool.Actions, timer *trigger.Scheduler, share tool.Tool) run.Offer {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
		if r.Apart() {
			return tool.Offered{}, nil
		}
		if r.Narrow() {
			return tool.Offered{Tools: []tool.Tool{board.Tool()}}, nil
		}
		offered, err := box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, leftOut(r, searches))
		if r.Unattended() {
			return offered, err
		}
		offered.Tools = append(offered.Tools, timer.Tools()...)
		if channel.CrossPost {
			offered.Tools = append(offered.Tools, share)
		}
		return offered, err
	}
}
