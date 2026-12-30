package bot

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/request"
)

const typeReply = "reply"

type Reply struct {
	access.Subject
	After        string
	Text         string
	Blocks       []any
	Unshared     []any
	UnsharedText string
	Repeats      string
	Private      bool
	Notice       bool
	Once         bool
	News         bool
}

type storedReply struct {
	Type  string `json:"type"`
	Reply Reply  `json:"reply"`
}

func (r Reply) lane() string {
	lane := "replies:" + laneOf(r.Subject)
	if r.Private {
		lane += ":" + r.User
	}
	return lane
}

func (r Reply) queue(ctx context.Context, tx pgx.Tx) error {
	raw, err := json.Marshal(storedReply{typeReply, r})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "insert into slack_events (id, lane, payload) values ('out:' || gen_random_uuid(), $1, $2)", r.lane(), raw)
	return err
}

type undelivered struct {
	error
	tries int
}

func (u undelivered) Unwrap() error { return u.error }

type unposted struct {
	error
	notice string
}

func (u unposted) Unwrap() error { return u.error }

func (b *Bot) deliver(ctx context.Context, event string, payload []byte) error {
	var s storedReply
	if err := json.Unmarshal(payload, &s); err != nil {
		return err
	}
	r := s.Reply
	err := b.post(ctx, "reply:"+event, r)
	final := access.IsDenied(err) || access.PostRefused(err) || r.Private && errors.Is(err, access.ErrUnsure) || r.Once && ctx.Err() == nil
	if err != nil && !final {
		if r.Private {
			return undelivered{err, patientAttempts}
		}
		return undelivered{err, tirelessAttempts}
	}
	if err != nil {
		b.Log.Warn("reply not delivered", "event", event, "error", err)
	}
	_, err = b.DB.Exec(ctx, closeEvent, event)
	return err
}

func (b *Bot) post(ctx context.Context, key string, r Reply) error {
	if r.Repeats != "" {
		var err error
		if r.Text, err = b.repeated(ctx, r); err != nil {
			return err
		}
	}
	if r.Notice {
		_, err := b.Guard.Once(ctx, effect.Effect{Key: key, Do: func(ctx context.Context) (any, error) { return "", b.Guard.Tell(ctx, r.Subject, r.Text) }})
		return err
	}
	p := access.Post{Subject: r.Subject, Key: key, Event: request.ReplyEvent, After: cmp.Or(r.After, r.Source), Private: r.Private, Forms: []access.Message{{Text: r.Text, UnsharedText: r.UnsharedText}}}
	if r.News {
		p.Event = request.NewsEvent
	}
	if len(r.Blocks) > 0 {
		p.Forms = append([]access.Message{{Text: r.Text, Blocks: r.Blocks, Unshared: r.Unshared, UnsharedText: r.UnsharedText}}, p.Forms...)
	}
	_, err := b.Guard.PostOnce(ctx, p)
	return err
}
