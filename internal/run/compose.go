package run

import (
	"context"
	"fmt"
	"time"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/settings"
)

func Request(guard *access.Guard, now func() time.Time) Compose {
	return func(ctx context.Context, r Run, channel settings.Channel) ([]llm.Block, error) {
		zone := ""
		if slack, err := guard.Slack(ctx, r.TeamID); err == nil {
			if user, err := slack.User(ctx, r.UserID); err == nil {
				zone = user.TZ
			}
		}
		return []llm.Block{{Kind: llm.Text, Text: opening(channel.Name, r.UserID, now(), zone) + r.Request}}, nil
	}
}

func opening(channel, user string, now time.Time, zone string) string {
	at := now.UTC().Format("2006-01-02T15:04Z")
	if loc, err := time.LoadLocation(zone); err == nil && zone != "" {
		at += fmt.Sprintf(" (%s: %s)", zone, now.In(loc).Format("2006-01-02 15:04"))
	}
	return fmt.Sprintf("Slack channel: #%s. Requester: <@%s>. Current time: %s.\n\n", channel, user, at)
}
