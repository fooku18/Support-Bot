package bot

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/coding/follow"
	"lumi/internal/render"
)

func (b *Bot) Follow(f *follow.Follower) { b.follower = f }

func (b *Bot) News(ctx context.Context, tx pgx.Tx, to access.Subject, text string) (sent func(), err error) {
	shown := render.Show(text)[0]
	r := Reply{Subject: to, Text: shown.Text, Blocks: shown.Blocks, News: true}
	return func() { b.lanes.Wake(r.lane()) }, r.queue(ctx, tx)
}

func (b *Bot) halt(ctx context.Context, tx pgx.Tx, m message, sure bool) (bool, error) {
	if b.follower == nil || !sure || m.control != controlStop {
		return false, nil
	}
	return b.follower.Halt(ctx, tx, m.Subject)
}
