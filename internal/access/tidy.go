package access

import (
	"context"

	"lumi/internal/slackapi/write"
	"lumi/internal/slacktransport"
)

func (g *Guard) writer(ctx context.Context, team string) (*write.Writer, error) {
	token, err := g.settings.BotToken(ctx, team)
	if err != nil {
		return nil, err
	}
	return write.New(g.transport, token), nil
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
	w, err := g.writer(ctx, s.Team)
	if err != nil {
		return err
	}
	p := slacktransport.Params{"channel": s.Channel, "user": s.User, "text": notice}
	if s.Thread != s.Source {
		p["thread_ts"] = s.Thread
	}
	return w.Private(ctx, p)
}
