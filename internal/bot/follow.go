package bot

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/render"
)

type Follower interface {
	Phrase(text string) func(ctx context.Context, tx pgx.Tx, in access.Subject) (answer string, err error)
	Halt(ctx context.Context, tx pgx.Tx, in access.Subject) (halted bool, err error)
	Repairs(ctx context.Context, tx pgx.Tx, in access.Subject) (bool, error)
}

func (b *Bot) Follow(f Follower) { b.follower = f }

func (b *Bot) News(ctx context.Context, tx pgx.Tx, to access.Subject, text string) (sent func(), err error) {
	r := reply(to, "", text)
	r.News = true
	return func() { b.lanes.Wake(r.lane()) }, r.queue(ctx, tx)
}

func reply(to access.Subject, after, text string) Reply {
	shown := render.Show(text)[0]
	return Reply{Subject: to, After: after, Text: shown.Text, Blocks: shown.Blocks}
}

func (b *Bot) phrase(m message) Work {
	if b.follower == nil || m.files > 0 {
		return nil
	}
	answer := b.follower.Phrase(m.text)
	if answer == nil {
		return nil
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		text, err := answer(ctx, tx, m.Subject)
		r := reply(m.Subject.OfThread(), m.Source, text)
		return Then{Say: &r}, err
	}
}

func (b *Bot) halt(ctx context.Context, tx pgx.Tx, m message, sure bool) (bool, error) {
	if b.follower == nil || !sure || m.control != controlStop {
		return false, nil
	}
	return b.follower.Halt(ctx, tx, m.Subject)
}

func (b *Bot) active(ctx context.Context, tx pgx.Tx, m message) (Then, error) {
	if b.follower == nil {
		return says(noticeActive)
	}
	repairs, err := b.follower.Repairs(ctx, tx, m.Subject)
	if err != nil || !repairs {
		return Then{Tell: noticeActive}, err
	}
	return says(noticeWatched)
}
