package follow

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/render"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

const (
	statusEvent  = "lumi_merge_request"
	surelyAbsent = time.Minute
	mostPages    = 20
)

var errUnsure = errors.New("slack did not confirm the message and does not show it yet")

type origin struct {
	Key string `json:"key"`
}

type sent struct {
	TS   string `json:"ts"`
	Text string `json:"text"`
}

func message(text string) access.Message {
	shown := render.Show(text)[0]
	return access.Message{Text: shown.Text, Blocks: shown.Blocks}
}

func (f *Follower) show(ctx context.Context, r *request, text string) error {
	if r.Message == "" {
		if r.Muted {
			return nil
		}
		now, err := f.post(ctx, r, fmt.Sprintf("merge-request:%s:%s:%d", r.Conversation, r.ProjectID, r.Messages), text)
		if err != nil {
			return err
		}
		r.Message, r.Shown = now.TS, now.Text
		if err := f.keep(ctx, f.DB, r, "message_ts = $3, shown = $4", r.Message, r.Shown); err != nil {
			return err
		}
	}
	if r.Shown == text {
		return nil
	}
	err := f.Guard.Update(ctx, r.subject(), r.Message, message(text))
	switch {
	case err == nil:
		return f.keep(ctx, f.DB, r, "shown = $3", text)
	case slacktransport.Code(err) != "message_not_found":
		return err
	}
	r.Message, r.Messages = "", r.Messages+1
	if err := f.keep(ctx, f.DB, r, "message_ts = '', messages = $3", r.Messages); err != nil {
		return err
	}
	return f.show(ctx, r, text)
}

func (f *Follower) post(ctx context.Context, r *request, key, text string) (now sent, err error) {
	raw, err := json.Marshal(origin{key})
	if err != nil {
		return now, err
	}
	out, err := f.Effects.Once(ctx, effect.Effect{
		Key: key,
		Do: func(ctx context.Context) (any, error) {
			m := message(text)
			m.Metadata = &slackapi.Metadata{EventType: statusEvent, EventPayload: raw}
			ts, err := f.Guard.Post(ctx, r.subject(), m)
			if access.NothingPosted(err) {
				return nil, effect.NotDone(err)
			}
			return sent{ts, text}, err
		},
		Look: func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
			slack, err := f.Guard.Slack(ctx, r.Team)
			if err != nil {
				return effect.Unknown, nil, err
			}
			all, complete, err := slack.Replies(ctx, r.Channel, r.Thread, r.Thread, "", mostPages)
			if err != nil {
				return effect.Unknown, nil, err
			}
			for _, m := range all {
				var by origin
				if m.Metadata.EventType == statusEvent && json.Unmarshal(m.Metadata.EventPayload, &by) == nil && by.Key == key {
					return effect.Found, sent{TS: m.TS}, nil
				}
			}
			if complete && f.Now().Sub(last) > surelyAbsent {
				return effect.Absent, nil, nil
			}
			return effect.Unknown, nil, nil
		},
	})
	switch {
	case err != nil:
		return now, err
	case out.State != effect.Done:
		return now, errUnsure
	}
	return now, json.Unmarshal(out.Result, &now)
}
