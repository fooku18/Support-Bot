package app

import (
	"context"
	"slices"

	"lumi/internal/codemode"
	"lumi/internal/db"
	"lumi/internal/integrations/atlassian"
	"lumi/internal/integrations/chart"
	"lumi/internal/integrations/cloudflare"
	"lumi/internal/integrations/datadog"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/integrations/opsgenie"
	"lumi/internal/integrations/optimizely"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/integrations/web"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
	"lumi/internal/trigger"
)

func integrations(c Config, d *db.DB, models *llm.Catalog, slack slacktool.Slack) []tool.Integration {
	return []tool.Integration{
		slacktool.Integration(slack),
		gitlabtool.Integration(httpClient()),
		atlassian.Integration(httpClient()),
		datadog.Integration(httpClient()),
		cloudflare.Integration(httpClient()),
		opsgenie.Integration(httpClient()),
		optimizely.Integration(httpClient()),
		remotemcp.Integration(slack.Settings, c.Outside(), slack.Log),
		web.Reading(web.Pages{Reader: c.pageReader(), DB: d, Refused: c.refused}),
		web.Searching(slices.ContainsFunc(models.All(), func(m llm.Model) bool { return m.WebSearch })),
		codemode.Integration(slack.Log),
	}
}

func described(all []tool.Integration) []settings.Kind {
	out := make([]settings.Kind, len(all))
	for i, one := range all {
		out[i] = one.Kind
	}
	return out
}

func own(board *progress.Board) []tool.Tool {
	return []tool.Tool{board.Tool(), chart.Tool()}
}

func leftOut(r run.Run, searches *slacktool.Actions) tool.Without {
	return func(t tool.Tool) bool {
		switch t.Name {
		case progress.Checklist:
			return r.Unattended()
		case slacktool.Search:
			return r.Unattended() || r.Borrowed() || r.Guided || !searches.Allow(r.Subject())
		case slacktool.Link:
			return r.InChannel() || r.Borrowed() || r.Guided
		case slacktool.Threads, web.Fetch:
			return r.InChannel()
		}
		return false
	}
}

func offer(box *tool.Toolbox, board *progress.Board, searches *slacktool.Actions, timer *trigger.Scheduler, share tool.Tool) func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
		if r.Apart() {
			return tool.Offered{}, nil
		}
		if r.Narrow() {
			return tool.Offered{Tools: []tool.Tool{board.Tool()}}, nil
		}
		offered, err := box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, leftOut(r, searches))
		if r.InChannel() {
			offered.Searches = 0
		}
		if r.Unattended() || r.Borrowed() || r.Subject().IsBot() {
			return offered, err
		}
		offered.Tools = append(offered.Tools, slices.DeleteFunc(timer.Tools(), func(t tool.Tool) bool { return r.Guided && t.Name == trigger.Later })...)
		if channel.CrossPost {
			offered.Tools = append(offered.Tools, share)
		}
		return offered, err
	}
}
