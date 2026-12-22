package run

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/render"
	"lumi/internal/slackapi"
)

const (
	noticeFailed  = "Something went wrong and I couldn’t finish this."
	noticeSteps   = "I used all %d steps before I could finish."
	noticeTime    = "I ran out of time before I could finish."
	noticeLength  = "My answer hit the model’s output limit before I could finish."
	noticeEmpty   = "I stopped before writing an answer."
	noticeRefused = "The model declined to answer this."
	retryHint     = "Press Try again or reply `continue` to run it again, or reply `cancel` to drop it."
)

const (
	answerEvent  = "lumi_answer"
	surelyAbsent = time.Minute
	keepAnswer   = 6 * time.Hour
)

type posted struct {
	TS string `json:"ts"`
}

func (e *Engine) deliver(ctx context.Context, r Run) error {
	wait := 5 * time.Second
	for {
		outcome, err := e.Effects.Once(ctx, effect.Effect{
			Key: "answer:" + r.ID,
			Do: func(ctx context.Context) (any, error) {
				ts, err := e.Guard.Post(ctx, r.subject(), e.message(r))
				if access.NothingPosted(err) {
					return nil, effect.NotDone(err)
				}
				return posted{ts}, err
			},
			Look: func(ctx context.Context, started time.Time) (effect.Finding, any, error) {
				return e.look(ctx, r, started)
			},
		})
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if access.IsDenied(err) {
			e.Log.Info("answer withheld", "run", r.ID, "reason", err)
			r.Outcome = outcomeWithheld
			return e.store.done(ctx, r)
		}
		if err == nil && outcome.State == effect.Done {
			e.Log.Info("answer delivered", "run", r.ID, "outcome", r.Outcome)
			return e.store.done(ctx, r)
		}
		if e.Now().Sub(r.CreatedAt) > keepAnswer {
			e.Log.Error("answer given up", "run", r.ID, "error", err)
			r.Outcome = outcomeWithheld
			return e.store.done(ctx, r)
		}
		e.Log.Warn("answer not delivered yet", "run", r.ID, "state", outcome.State, "error", err, "retry_in", wait)
		e.Sleep(ctx, wait)
		wait = min(wait*2, 5*time.Minute)
	}
}

func (e *Engine) message(r Run) access.Message {
	payload, _ := json.Marshal(map[string]string{"run_id": r.ID})
	footer := render.Footer(e.Models.Model(r.Model).Name(), r.Effort, r.Outcome != outcomeAnswer)
	return access.Message{
		Text:     r.Answer,
		Blocks:   render.Answer(r.Answer, footer),
		Metadata: &slackapi.Metadata{EventType: answerEvent, EventPayload: payload},
	}
}

func (e *Engine) look(ctx context.Context, r Run, started time.Time) (effect.Finding, any, error) {
	slack, err := e.Guard.Slack(ctx, r.TeamID)
	if err != nil {
		return effect.Unknown, nil, err
	}
	messages, err := slack.Thread(ctx, r.ChannelID, r.ThreadTS, r.SourceTS)
	if err != nil {
		return effect.Unknown, nil, fmt.Errorf("read the thread: %w", err)
	}
	for _, m := range messages {
		var payload struct {
			RunID string `json:"run_id"`
		}
		json.Unmarshal(m.Metadata.EventPayload, &payload)
		if m.Metadata.EventType == answerEvent && payload.RunID == r.ID {
			return effect.Found, posted{m.TS}, nil
		}
	}
	if e.Now().Sub(started) > surelyAbsent {
		return effect.Absent, nil, nil
	}
	return effect.Unknown, nil, nil
}
