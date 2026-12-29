package access

import (
	"context"
	"encoding/json"
	"errors"
	"maps"

	"lumi/internal/effect"
	"lumi/internal/slackapi"
)

const pagesToLook = 20

var ErrUnsure = errors.New("slack did not confirm the message and does not show it yet")

type standing struct{ error }

func (s standing) Unwrap() error { return s.error }

func MayStand(err error) bool {
	_, may := errors.AsType[standing](err)
	return may
}

type Posted struct {
	ID    string
	Fresh bool
}

func (g *Guard) Once(ctx context.Context, e effect.Effect) (Posted, error) {
	do := e.Do
	e.Do = func(ctx context.Context) (any, error) {
		id, err := do(ctx)
		if NothingPosted(err) {
			return nil, effect.NotDone(err)
		}
		return id, err
	}
	out, err := g.Effects.Once(ctx, e)
	if err == nil && out.State != effect.Done {
		err = ErrUnsure
	}
	if err != nil && out.State != "" {
		err = standing{err}
	}
	if err != nil {
		return Posted{}, err
	}
	posted := Posted{Fresh: !out.Reused}
	return posted, json.Unmarshal(out.Result, &posted.ID)
}

type Post struct {
	Subject
	Key     string
	Event   string
	Origin  map[string]string
	After   string
	New     bool
	Private bool
	Forms   []Message
}

func (g *Guard) PostOnce(ctx context.Context, p Post) (Posted, error) {
	origin := map[string]string{"key": p.Key}
	maps.Copy(origin, p.Origin)
	raw, err := json.Marshal(origin)
	if err != nil {
		return Posted{}, err
	}
	post, place := g.Post, p.Subject
	if p.New {
		post, place.Thread = g.PostNew, ""
	}
	e := effect.Effect{Key: p.Key, Do: func(ctx context.Context) (any, error) {
		var id string
		err := g.first(p.Subject, p.Forms, func(m Message) (err error) {
			if p.Private {
				return g.Whisper(ctx, p.Subject, m)
			}
			m.Metadata = &slackapi.Metadata{EventType: p.Event, EventPayload: raw}
			id, err = post(ctx, p.Subject, m)
			return err
		})
		return id, err
	}}
	if !p.Private {
		e.Look = func(ctx context.Context) (any, bool, error) { return g.Find(ctx, place, p.After, p.is) }
	}
	return g.Once(ctx, e)
}

func (p Post) is(m slackapi.Message) bool {
	var by struct {
		Key string `json:"key"`
	}
	return m.Metadata.EventType == p.Event && json.Unmarshal(m.Metadata.EventPayload, &by) == nil && by.Key == p.Key
}

func (g *Guard) Find(ctx context.Context, s Subject, after string, is func(m slackapi.Message) bool) (ts any, complete bool, err error) {
	slack, err := g.Slack(ctx, s.Team)
	if err != nil {
		return nil, false, err
	}
	var all []slackapi.Message
	if s.Thread == "" {
		all, complete, err = slack.History(ctx, s.Channel, after, "", pagesToLook)
	} else {
		all, complete, err = slack.Replies(ctx, s.Channel, s.Thread, after, "", pagesToLook)
	}
	if err != nil {
		return nil, false, err
	}
	for _, m := range all {
		if is(m) {
			return m.TS, complete, nil
		}
	}
	return nil, complete, nil
}
