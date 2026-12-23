package bot

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/request"
	"lumi/internal/slackapi"
)

const (
	typeReply    = "reply"
	surelyAbsent = time.Minute
	pagesToLook  = 20
)

type Reply struct {
	access.Subject
	After   string
	Text    string
	Blocks  []any
	Private bool
	Notice  bool
	News    bool
}

type storedReply struct {
	Type  string `json:"type"`
	Reply Reply  `json:"reply"`
}

func (r Reply) payload() ([]byte, error) { return json.Marshal(storedReply{typeReply, r}) }

func (r Reply) lane() string {
	lane := "replies:" + laneOf(r.Subject)
	if r.Private {
		lane += ":" + r.User
	}
	return lane
}

func (r Reply) keep(ctx context.Context, tx pgx.Tx, event string) error {
	raw, err := r.payload()
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "update slack_events set payload = $2, lane = $3, attempts = 0 where id = $1", event, raw, r.lane())
	return err
}

func (r Reply) queue(ctx context.Context, tx pgx.Tx) error {
	raw, err := r.payload()
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "insert into slack_events (id, lane, payload) values ('reply:' || gen_random_uuid(), $1, $2)", r.lane(), raw)
	return err
}

var errUnsure = errors.New("slack did not confirm a message and does not show it yet")

type unconfirmed struct {
	error
	mayStand bool
	notice   string
}

func (u unconfirmed) Unwrap() error { return u.error }

type undelivered struct {
	error
	tries int
}

func (u undelivered) Unwrap() error { return u.error }

func (b *Bot) deliver(ctx context.Context, event string, payload []byte) error {
	var s storedReply
	if err := json.Unmarshal(payload, &s); err != nil {
		return err
	}
	r := s.Reply
	_, err := b.postReply(ctx, event, r)
	if access.PostRefused(err) && len(r.Blocks) > 0 {
		b.Log.Warn("slack refuses the blocks of a reply", "event", event, "error", err)
		r.Blocks = nil
		_, err = b.postReply(ctx, event, r)
	}
	final := access.IsDenied(err) || access.PostRefused(err) || r.Private && errors.Is(err, errUnsure)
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

func (b *Bot) postReply(ctx context.Context, event string, r Reply) (string, error) {
	if r.Private {
		return b.once(ctx, "reply:"+event, request.ReplyEvent, func(ctx context.Context, _ *slackapi.Metadata) (string, error) {
			if r.Notice {
				return "", b.Guard.Tell(ctx, r.Subject, r.Text)
			}
			return "", b.Guard.Whisper(ctx, r.Subject, access.Message{Text: r.Text, Blocks: r.Blocks})
		}, nil)
	}
	kind := request.ReplyEvent
	if r.News {
		kind = request.NewsEvent
	}
	return b.once(ctx, "reply:"+event, kind, func(ctx context.Context, m *slackapi.Metadata) (string, error) {
		return b.Guard.Post(ctx, r.Subject, access.Message{Text: r.Text, Blocks: r.Blocks, Metadata: m})
	}, func(ctx context.Context) ([]slackapi.Message, bool, error) {
		slack, err := b.Guard.Slack(ctx, r.Team)
		if err != nil {
			return nil, false, err
		}
		return slack.Replies(ctx, r.Channel, r.Thread, cmp.Or(r.After, r.Source), "", pagesToLook)
	})
}

type posting func(ctx context.Context, m *slackapi.Metadata) (ts string, err error)

func (b *Bot) once(ctx context.Context, key, event string, post posting, read func(ctx context.Context) (all []slackapi.Message, complete bool, err error)) (string, error) {
	type origin struct {
		Key string `json:"key"`
	}
	raw, err := json.Marshal(origin{key})
	if err != nil {
		return "", err
	}
	e := effect.Effect{Key: key, Do: func(ctx context.Context) (any, error) {
		ts, err := post(ctx, &slackapi.Metadata{EventType: event, EventPayload: raw})
		if access.NothingPosted(err) {
			return nil, effect.NotDone(err)
		}
		return ts, err
	}}
	if read != nil {
		e.Look = func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
			messages, complete, err := read(ctx)
			if err != nil {
				return effect.Unknown, nil, err
			}
			for _, m := range messages {
				var found origin
				if m.Metadata.EventType == event && json.Unmarshal(m.Metadata.EventPayload, &found) == nil && found.Key == key {
					return effect.Found, m.TS, nil
				}
			}
			if complete && b.Now().Sub(last) > surelyAbsent {
				return effect.Absent, nil, nil
			}
			return effect.Unknown, nil, nil
		}
	}
	outcome, err := b.Effects.Once(ctx, e)
	if err == nil && outcome.State != effect.Done {
		err = errUnsure
	}
	if err != nil {
		_, begun, unread := b.Effects.Recall(ctx, key)
		return "", unconfirmed{error: err, mayStand: begun || unread != nil}
	}
	var ts string
	return ts, json.Unmarshal(outcome.Result, &ts)
}
