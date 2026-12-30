package access

import (
	"context"

	"lumi/internal/slackapi/write"
)

func (g *Guard) writer(ctx context.Context, team string) (*write.Writer, error) {
	bot, err := g.settings.Bot(ctx, team)
	if err != nil {
		return nil, err
	}
	return write.New(g.as(bot), bot.Token), nil
}

func (g *Guard) RemoveOwn(ctx context.Context, s Subject, ts string) error {
	w, err := g.writer(ctx, s.Team)
	if err != nil {
		return err
	}
	return w.Delete(ctx, s.Channel, ts)
}

func (g *Guard) Mark(ctx context.Context, s Subject, emoji string, on bool) error {
	if on {
		if _, err := g.DuringRun(ctx, s); err != nil {
			return err
		}
	}
	w, err := g.writer(ctx, s.Team)
	if err != nil {
		return err
	}
	return w.React(ctx, s.Channel, s.Source, emoji, on)
}

func (g *Guard) Tell(ctx context.Context, s Subject, notice string) error {
	if s.IsBot() {
		return nil
	}
	if s.Direct() {
		slack, err := g.Slack(ctx, s.Team)
		if err == nil {
			err = g.ownDirect(ctx, slack, s, beforePost)
		}
		if IsDenied(err) {
			g.log.Warn("private notice not sent", "channel", s.Channel, "reason", err)
			return nil
		}
		if err != nil {
			return notPosted{err}
		}
	}
	w, err := g.writer(ctx, s.Team)
	if err != nil {
		return err
	}
	return w.Private(ctx, Message{Text: notice}.whisper(s))
}
