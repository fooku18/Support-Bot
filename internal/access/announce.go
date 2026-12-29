package access

import (
	"context"

	"lumi/internal/slackapi"
	"lumi/internal/slackapi/write"
)

func (g *Guard) Present(ctx context.Context, team, channel string) (slackapi.Channel, error) {
	slack, err := g.Slack(ctx, team)
	if err != nil {
		return slackapi.Channel{}, err
	}
	return present(ctx, slack, channel)
}

func (g *Guard) Announce(ctx context.Context, team, channel string, m Message) (string, error) {
	bot, err := g.settings.Bot(ctx, team)
	if err != nil {
		return "", notPosted{err}
	}
	if _, err := present(ctx, slackapi.New(g.as(bot), bot.Token), channel); err != nil {
		return "", notPosted{err}
	}
	return write.New(g.as(bot), bot.Token).Post(ctx, m.params(Subject{Channel: channel}))
}
