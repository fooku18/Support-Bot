package access

import (
	"context"
	"time"

	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

func (g *Guard) checkDirect(ctx context.Context, slack *slackapi.Client, s Subject, reuse time.Duration) error {
	if s.IsBot() {
		return &Denied{notFullMember}
	}
	if err := g.ownDirect(ctx, slack, s, reuse); err != nil {
		return err
	}
	return g.fullMember(ctx, s, reuse)
}

func (g *Guard) ownDirect(ctx context.Context, slack *slackapi.Client, s Subject, reuse time.Duration) error {
	return g.confirm("direct "+s.Team+" "+s.Channel+" "+s.User, reuse, func() error {
		info, err := slack.Channel(ctx, s.Channel)
		if err != nil && slacktransport.Code(err) != "channel_not_found" {
			return err
		}
		if !info.IsDirect || info.User == "" || info.User != s.User {
			return &Denied{notOwnDirect}
		}
		return nil
	})
}
