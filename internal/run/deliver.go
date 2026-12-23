package run

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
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
	mentionHint   = "Mention me to try again."
	OpenQuestion  = "A question is waiting in this thread. Answer it or reply `stop`."

	NoticeWithheld = "I can’t show the result here, because access to this thread changed. Ask again in a new thread."
)

const (
	correctionPrefix = "The requester sent this while you were working. Take it into account from now on; where it conflicts with the request, it wins:\n\n"
	overtakenPrefix  = "The requester sent this while you were working, but before the message of theirs that you read last. Take it into account from now on; where it conflicts with the request, it wins; where it conflicts with that later message, the later one wins:\n\n"
	lateCorrection   = "A message you sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies."
	RetryPrefix      = "Retry the stopped request as a fresh run. Use the thread for context.\n\n"
	leftOpen         = "The message before this request was left without an answer because this request came in; nothing you wrote for it was posted. If it is still open, answer it too."
)

const (
	RetryAction = "resume_stopped_request"
	StatusEvent = "support_agent_run_status"
)

const (
	noticeEvent   = "lumi_notice"
	questionEvent = "lumi_question"
	surelyAbsent  = time.Minute
	lookedThrough = 20
	keepAnswer    = 6 * time.Hour
	fileTries     = 6
	fileShown     = 10 * time.Second
)

type posted struct {
	TS   string `json:"ts,omitempty"`
	File string `json:"file,omitempty"`
}

type origin struct {
	Run  string `json:"run_id"`
	Call string `json:"call_id,omitempty"`
	File string `json:"file_id,omitempty"`
}

type post struct {
	key    string
	event  string
	origin origin
	text   string
	below  []any
	plain  string
}

func (e *Engine) deliver(ctx context.Context, r Run) error {
	if r.Apart() {
		e.Log.Info("answer kept for GitLab", "run", r.ID, "outcome", r.Outcome)
		return e.close(ctx, r)
	}
	if r.kind().Quiet && (r.Outcome == outcomeStopped || r.Outcome == outcomeFailed) {
		e.Log.Warn("run ended without an answer; nothing is posted", "run", r.ID, "trigger", r.Origin, "why", r.Answer)
		return e.close(ctx, r)
	}
	if r.State == stateAsking {
		e.observer(r).Ended(ctx, r)
	}
	wait, since := 5*time.Second, e.Now()
	for try := 1; ; try++ {
		ts, err := e.send(ctx, r, try)
		if ctx.Err() != nil || errors.Is(err, errMoved) {
			return errors.Join(ctx.Err(), err)
		}
		if access.IsDenied(err) {
			e.Log.Info("answer withheld", "run", r.ID, "reason", err)
			return e.withhold(ctx, r, outcomeWithheld, err)
		}
		if err == nil && r.State == stateAsking {
			e.Log.Info("question asked", "run", r.ID)
			return nil
		}
		if err == nil {
			e.Log.Info("answer delivered", "run", r.ID, "outcome", r.Outcome)
			r.AnswerTS = ts
			return e.close(ctx, r)
		}
		if try > 1 && r.kind().Yields && r.State == stateAnswered && r.Outcome != outcomeCanceled {
			waits, dberr := e.store.mentionWaits(ctx, r)
			if dberr != nil {
				return dberr
			}
			if waits {
				e.Log.Warn("answer not posted; a mention takes its place", "run", r.ID, "error", err)
				r.Outcome = outcomeReplaced
				return e.close(ctx, r)
			}
		}
		if e.Now().Sub(since) > keepAnswer {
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

func (e *Engine) withhold(ctx context.Context, r Run, outcome string, why error) error {
	if r.Kind == Mention && !access.NotMember(why) && !access.Deleted(why) {
		_, err := e.once(ctx, "withheld:"+r.ID, func(ctx context.Context) (posted, error) {
			return posted{}, e.Guard.Tell(ctx, r.Subject(), NoticeWithheld)
		}, nil)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			e.Log.Warn("the requester is not told that a result is withheld", "run", r.ID, "error", err)
		}
	}
	r.Outcome = outcome
	return e.close(ctx, r)
}

func (e *Engine) send(ctx context.Context, r Run, try int) (string, error) {
	if r.State == stateAsking {
		return "", e.sendQuestion(ctx, r)
	}
	if e.Aside != nil && r.Outcome != outcomeAnswer {
		r.Answer = strings.TrimSpace(r.Answer + "\n\n" + e.Aside(ctx, r))
	}
	if r.Outcome == outcomeCanceled {
		return e.post(ctx, r, post{key: "notice:" + r.ID, event: noticeEvent, origin: origin{Run: r.ID}, text: r.Answer})
	}
	if r.InChannel() {
		line := render.Triggered(r.Kind, r.OriginName, r.UserID)
		return e.post(ctx, r, post{key: "answer:" + r.ID, event: slackapi.AnswerEvent, origin: origin{Run: r.ID}, text: render.Shorten(r.Answer), below: []any{render.Context(line)}, plain: line})
	}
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
	footer := render.Footer(e.Models.Model(r.Model).Name(), r.Effort, r.Outcome != outcomeAnswer)
	below := []any{render.Context(footer)}
	if r.Retry {
		below = append(below, render.Buttons(RetryAction, render.Button{Action: RetryAction, Text: "Try again", Value: r.ID}))
	}
	if e.Buttons != nil {
		below = append(below, e.Buttons(ctx, r, !long || file != "")...)
	}
	return e.post(ctx, r, post{key: "answer:" + r.ID, event: slackapi.AnswerEvent, origin: origin{Run: r.ID, File: file}, text: text, below: below, plain: footer})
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

func (e *Engine) post(ctx context.Context, r Run, p post) (string, error) {
	sent, err := e.once(ctx, p.key,
		func(ctx context.Context) (posted, error) {
			ts, err := e.postOnce(ctx, r, p)
			return posted{TS: ts}, err
		},
		func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
			return e.look(ctx, r, last, func(m slackapi.Message) (posted, bool) {
				var found origin
				json.Unmarshal(m.Metadata.EventPayload, &found)
				return posted{TS: m.TS}, m.Metadata.EventType == p.event && found.Run == p.origin.Run && found.Call == p.origin.Call
			})
		})
	return sent.TS, err
}

func (e *Engine) postOnce(ctx context.Context, r Run, p post) (ts string, err error) {
	raw, err := json.Marshal(p.origin)
	if err != nil {
		return "", err
	}
	for _, form := range render.Show(p.text) {
		m := access.Message{Text: form.Text, Metadata: &slackapi.Metadata{EventType: p.event, EventPayload: raw}}
		if form.Blocks != nil {
			m.Blocks = append(form.Blocks, p.below...)
		} else if p.plain != "" {
			m.Text += "\n\n" + p.plain
		}
		if ts, err = e.Guard.Post(ctx, r.Subject(), m); !access.PostRefused(err) {
			return ts, err
		}
		e.Log.Warn("slack refuses a form of a message", "run", r.ID, "event", p.event, "blocks", len(m.Blocks), "error", err)
	}
	return "", err
}

func (e *Engine) look(ctx context.Context, r Run, last time.Time, match func(m slackapi.Message) (posted, bool)) (effect.Finding, any, error) {
	slack, err := e.Guard.Slack(ctx, r.TeamID)
	if err != nil {
		return effect.Unknown, nil, err
	}
	var messages []slackapi.Message
	complete := true
	if r.InChannel() {
		messages, complete, err = slack.History(ctx, r.ChannelID, slackapi.Timestamp(r.CreatedAt.Add(-surelyAbsent)), "", lookedThrough)
	} else {
		messages, err = slack.Thread(ctx, r.ChannelID, r.ThreadTS, r.SourceTS)
	}
	if err != nil {
		return effect.Unknown, nil, fmt.Errorf("read what is posted: %w", err)
	}
	for _, m := range messages {
		if found, ok := match(m); ok {
			return effect.Found, found, nil
		}
	}
	if complete && e.Now().Sub(last) > surelyAbsent {
		return effect.Absent, nil, nil
	}
	return effect.Unknown, nil, nil
}
