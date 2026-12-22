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
	"lumi/internal/slacktransport"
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
	fileTries    = 6
	fileShown    = 10 * time.Second
)

type posted struct {
	TS   string `json:"ts,omitempty"`
	File string `json:"file,omitempty"`
}

func (e *Engine) deliver(ctx context.Context, r Run) error {
	wait := 5 * time.Second
	for try := 1; ; try++ {
		ts, err := e.send(ctx, r, try)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if access.IsDenied(err) {
			e.Log.Info("answer withheld", "run", r.ID, "reason", err)
			r.Outcome = outcomeWithheld
			return e.close(ctx, r)
		}
		if err == nil {
			e.Log.Info("answer delivered", "run", r.ID, "outcome", r.Outcome)
			r.AnswerTS = ts
			return e.close(ctx, r)
		}
		if e.Now().Sub(r.CreatedAt) > keepAnswer {
			e.Log.Error("answer given up", "run", r.ID, "error", err)
			r.Outcome = outcomeWithheld
			return e.close(ctx, r)
		}
		pause := max(wait, slacktransport.RetryAfter(err))
		e.Log.Warn("answer not delivered yet", "run", r.ID, "error", err, "retry_in", pause)
		e.Sleep(ctx, pause)
		wait = min(wait*2, 5*time.Minute)
	}
}

func (e *Engine) send(ctx context.Context, r Run, try int) (string, error) {
	text, long := render.Beginning(r.Answer)
	file := ""
	if long {
		var err error
		if file, err = e.attach(ctx, r); err != nil {
			if access.IsDenied(err) || (try < fileTries && !slacktransport.Refused(err)) {
				return "", err
			}
			e.Log.Error("the file of an answer is not attached", "run", r.ID, "error", err)
		}
		notice := render.AnswerAttached
		if file == "" {
			notice = render.AnswerNotShown
		}
		text = notice + "\n\n" + text
	}
	sent, err := e.once(ctx, "answer:"+r.ID,
		func(ctx context.Context) (posted, error) { return e.post(ctx, r, text, file) },
		func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
			return e.look(ctx, r, last, func(m slackapi.Message) (posted, bool) {
				var payload struct {
					RunID string `json:"run_id"`
				}
				json.Unmarshal(m.Metadata.EventPayload, &payload)
				return posted{TS: m.TS}, m.Metadata.EventType == answerEvent && payload.RunID == r.ID
			})
		})
	return sent.TS, err
}

func (e *Engine) attach(ctx context.Context, r Run) (string, error) {
	uploaded, err := e.once(ctx, "answer-upload:"+r.ID,
		func(ctx context.Context) (posted, error) {
			id, err := e.Guard.Upload(ctx, r.Subject(), render.AnswerFile, []byte(r.Answer))
			return posted{File: id}, err
		},
		func(context.Context, time.Time) (effect.Finding, any, error) { return effect.Absent, nil, nil })
	if err != nil {
		return "", err
	}
	look := func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
		return e.look(ctx, r, last, func(m slackapi.Message) (posted, bool) { return uploaded, m.HasFile(uploaded.File) })
	}
	_, err = e.once(ctx, "answer-file:"+r.ID, func(ctx context.Context) (posted, error) {
		if err := e.Guard.Share(ctx, r.Subject(), uploaded.File, render.AnswerFile); err != nil {
			return posted{}, err
		}
		waiting, cancel := context.WithTimeout(ctx, fileShown)
		defer cancel()
		for range int(fileShown / time.Second) {
			if finding, _, _ := look(waiting, e.Now()); finding == effect.Found || waiting.Err() != nil {
				break
			}
			e.Sleep(waiting, time.Second)
		}
		return uploaded, nil
	}, look)
	if err != nil {
		return "", err
	}
	return uploaded.File, nil
}

func (e *Engine) once(ctx context.Context, key string, do func(ctx context.Context) (posted, error), look func(ctx context.Context, last time.Time) (effect.Finding, any, error)) (posted, error) {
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

func (e *Engine) post(ctx context.Context, r Run, text, file string) (posted, error) {
	payload := map[string]string{"run_id": r.ID}
	if file != "" {
		payload["file_id"] = file
	}
	raw, _ := json.Marshal(payload)
	footer := render.Footer(e.Models.Model(r.Model).Name(), r.Effort, r.Outcome != outcomeAnswer)
	below := []any{render.Context(footer)}
	if e.Buttons != nil {
		below = append(below, e.Buttons(r)...)
	}
	var err error
	for _, form := range render.Show(text) {
		m := access.Message{Text: form.Text, Metadata: &slackapi.Metadata{EventType: answerEvent, EventPayload: raw}}
		if form.Blocks != nil {
			m.Blocks = append(form.Blocks, below...)
		} else {
			m.Text += "\n\n" + footer
		}
		var ts string
		if ts, err = e.Guard.Post(ctx, r.Subject(), m); !access.PostRefused(err) {
			return posted{TS: ts}, err
		}
		e.Log.Warn("slack refuses a form of an answer", "run", r.ID, "blocks", len(m.Blocks), "error", err)
	}
	return posted{}, err
}

func (e *Engine) look(ctx context.Context, r Run, last time.Time, match func(m slackapi.Message) (posted, bool)) (effect.Finding, any, error) {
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
	if e.Now().Sub(last) > surelyAbsent {
		return effect.Absent, nil, nil
	}
	return effect.Unknown, nil, nil
}
