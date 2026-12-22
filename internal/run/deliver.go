package run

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
)

const (
	noticeFailed  = "Something went wrong and I couldn’t finish this."
	noticeSteps   = "I used all %d steps before I could finish."
	noticeTime    = "I ran out of time before I could finish."
	noticeLength  = "My answer hit the model’s output limit before I could finish."
	noticeEmpty   = "I stopped before writing an answer."
	noticeRefused = "The model declined to answer this."
	retryHint     = "Press Try again or reply `continue` to run it again, or reply `cancel` to drop it."
	OpenQuestion  = "A question is waiting in this thread. Answer it or reply `stop`."
)

const (
	correctionPrefix = "The requester sent this while you were working. Take it into account from now on; where it conflicts with the request, it wins:\n\n"
	lateCorrection   = "A message you sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies."
	retryPrefix      = "Retry the stopped request as a fresh run. Use the thread for context.\n\n"
)

const RetryAction = "resume_stopped_request"

const (
	answerEvent  = "lumi_answer"
	noticeEvent  = "lumi_notice"
	surelyAbsent = time.Minute
	keepAnswer   = 6 * time.Hour
)

type posted struct {
	TS string `json:"ts"`
}

func (e *Engine) deliver(ctx context.Context, r Run) error {
	wait, since := 5*time.Second, e.Now()
	for {
		err := e.send(ctx, r)
		if ctx.Err() != nil || errors.Is(err, errMoved) {
			return errors.Join(ctx.Err(), err)
		}
		if access.IsDenied(err) {
			e.Log.Info("answer withheld", "run", r.ID, "reason", err)
			r.Outcome = outcomeWithheld
			return e.close(ctx, r)
		}
		if err == nil && r.State == stateAsking {
			e.Log.Info("question asked", "run", r.ID)
			return nil
		}
		if err == nil {
			e.Log.Info("answer delivered", "run", r.ID, "outcome", r.Outcome)
			return e.close(ctx, r)
		}
		if e.Now().Sub(since) > keepAnswer {
			e.Log.Error("answer given up", "run", r.ID, "error", err)
			r.Outcome = outcomeWithheld
			return e.close(ctx, r)
		}
		e.Log.Warn("answer not delivered yet", "run", r.ID, "error", err, "retry_in", wait)
		e.Sleep(ctx, wait)
		wait = min(wait*2, 5*time.Minute)
	}
}

func (e *Engine) send(ctx context.Context, r Run) error {
	if r.State == stateAsking {
		return e.sendQuestion(ctx, r)
	}
	key, m := "answer:"+r.ID, e.message(r)
	if r.Outcome == outcomeCanceled {
		key = "notice:" + r.ID
	}
	_, err := e.once(ctx, key,
		func(ctx context.Context) (posted, error) {
			ts, err := e.Guard.Post(ctx, r.subject(), m)
			return posted{TS: ts}, err
		},
		func(ctx context.Context, started time.Time) (effect.Finding, any, error) {
			return e.look(ctx, r, started, func(found slackapi.Message) (posted, bool) {
				var payload struct {
					RunID string `json:"run_id"`
				}
				json.Unmarshal(found.Metadata.EventPayload, &payload)
				return posted{TS: found.TS}, found.Metadata.EventType == m.Metadata.EventType && payload.RunID == r.ID
			})
		})
	return err
}

func (e *Engine) once(ctx context.Context, key string, do func(ctx context.Context) (posted, error), look func(ctx context.Context, started time.Time) (effect.Finding, any, error)) (posted, error) {
	outcome, err := e.Effects.Once(ctx, effect.Effect{Key: key, Look: look, Do: func(ctx context.Context) (any, error) {
		sent, err := do(ctx)
		if access.NothingPosted(err) {
			return nil, effect.NotDone(err)
		}
		return sent, err
	}})
	if err != nil {
		return posted{}, err
	}
	if outcome.State != effect.Done {
		return posted{}, errors.New("slack did not confirm the post and does not show it yet")
	}
	var sent posted
	return sent, json.Unmarshal(outcome.Result, &sent)
}

func (e *Engine) message(r Run) access.Message {
	payload, _ := json.Marshal(map[string]string{"run_id": r.ID})
	if r.Outcome == outcomeCanceled {
		return access.Message{Text: r.Answer, Blocks: []any{render.Markdown(r.Answer)}, Metadata: &slackapi.Metadata{EventType: noticeEvent, EventPayload: payload}}
	}
	footer := render.Footer(e.Models.Model(r.Model).Name(), r.Effort, r.Outcome != outcomeAnswer)
	m := access.Message{Text: r.Answer, Blocks: render.Answer(r.Answer, footer), Metadata: &slackapi.Metadata{EventType: answerEvent, EventPayload: payload}}
	if r.Retry {
		m.Blocks = append(m.Blocks, tryAgain(r))
	}
	return m
}

func tryAgain(r Run) render.Block {
	return render.Buttons(RetryAction, render.Button{Action: RetryAction, Text: "Try again", Value: r.ID})
}

func (e *Engine) look(ctx context.Context, r Run, started time.Time, match func(m slackapi.Message) (posted, bool)) (effect.Finding, any, error) {
	slack, err := e.Guard.Slack(ctx, r.TeamID)
	if err != nil {
		return effect.Unknown, nil, err
	}
	messages, err := slack.Thread(ctx, r.ChannelID, r.ThreadTS, r.SourceTS)
	if err != nil {
		return effect.Unknown, nil, fmt.Errorf("read the thread: %w", err)
	}
	for _, m := range messages {
		if found, ok := match(m); ok {
			return effect.Found, found, nil
		}
	}
	if e.Now().Sub(started) > surelyAbsent {
		return effect.Absent, nil, nil
	}
	return effect.Unknown, nil, nil
}
