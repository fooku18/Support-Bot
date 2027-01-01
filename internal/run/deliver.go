package run

import (
	"context"
	"errors"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/llm"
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
	OpenQuestion  = "A question is waiting in this thread. Answer it or reply `stop`."

	whoReads       = "Only you and I see this chat. The people who run me can look up your questions and my answers until they are deleted, 90 days after the last question in a thread. If an answer could help others, ask in a channel."
	NoticeWithheld = "I can’t show the result here, because access to this thread changed. Ask again in a new thread."
)

const (
	correctionPrefix = "%s sent this while you were working. Take it into account from now on; where it conflicts with the request or with an earlier message, it wins:\n\n"
	overtakenPrefix  = "%s sent this while you were working, but before a message that you have read already. Take it into account from now on; where it conflicts with the request, it wins; where it conflicts with that later message, the later one wins:\n\n"
	lateCorrection   = "A message that was sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies."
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
	clocksDiffer  = time.Minute
	keepAnswer    = 6 * time.Hour
	fileTries     = 6
	fileShown     = 10 * time.Second
)

type post struct {
	key   string
	event string
	call  string
	text  string
	below []any
	plain string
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
		e.ended(ctx, r)
	}
	stored, wait, since := r.Answer, 5*time.Second, e.Now()
	for try := 1; ; try++ {
		if r.State != stateAsking && r.Outcome != outcomeAnswer {
			r.Answer = e.withAsides(ctx, r, stored)
		}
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
		_, err := e.Guard.Once(ctx, effect.Effect{Key: "withheld:" + r.ID, Do: func(ctx context.Context) (any, error) {
			return "", e.Guard.Tell(ctx, r.Subject(), NoticeWithheld)
		}})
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
	if r.Outcome == outcomeCanceled {
		return e.post(ctx, r, post{key: "notice:" + r.ID, event: noticeEvent, text: r.Answer})
	}
	if r.InChannel() {
		line := render.Triggered(r.Kind, r.OriginName, r.UserID)
		return e.post(ctx, r, post{key: "answer:" + r.ID, event: slackapi.AnswerEvent, text: render.Shorten(r.Answer), below: []any{render.Context(line)}, plain: line})
	}
	_, long := render.Beginning(r.Answer)
	attached := !long
	if long {
		if err := e.attach(ctx, r); err != nil {
			if access.IsDenied(err) || (try < fileTries && !slacktransport.Refused(err)) {
				return "", err
			}
			e.Log.Error("the file of an answer is not attached", "run", r.ID, "error", err)
		} else {
			attached = true
		}
	}
	p, err := e.answerOf(ctx, r, attached)
	if err != nil {
		return "", err
	}
	return e.post(ctx, r, p)
}

func (e *Engine) withAsides(ctx context.Context, r Run, notice string) string {
	return strings.TrimSpace(notice + "\n\n" + e.asides(ctx, r))
}

func (e *Engine) Reshow(ctx context.Context, id string, as access.Subject) error {
	r, err := db.One[Run](ctx, e.DB, "select "+runColumns+" from runs where id::text = $1", id)
	if err != nil {
		return err
	}
	if r.State != stateDone || r.Outcome != outcomeAnswer || r.AnswerTS == "" {
		return nil
	}
	defer e.edits.hold(r.ID)()
	if folded, err := e.store.folded(ctx, r.ID); err != nil || folded {
		return err
	}
	_, long := render.Beginning(r.Answer)
	attached := !long
	if long {
		file, _, err := e.Guard.Effects.Recall(ctx, attachedKey(r.ID))
		if err != nil {
			return err
		}
		attached = file.State == effect.Done
	}
	p, err := e.answerOf(ctx, r, attached)
	if err != nil {
		return err
	}
	return e.Guard.Update(ctx, as, r.AnswerTS, p.forms()...)
}

func attachedKey(run string) string { return "answer-file:" + run }

func (e *Engine) answerOf(ctx context.Context, r Run, attached bool) (post, error) {
	text, long := render.Beginning(r.Answer)
	if long {
		notice := render.AnswerAttached
		if !attached {
			notice = render.AnswerNotShown
		}
		text = notice + "\n\n" + text
	}
	model := e.Models.Model(r.Model)
	if r.Model != "" && model.Key != r.Model {
		model = llm.Model{Key: r.Model}
	}
	footer := render.Footer(model.Name(), r.Effort, r.Outcome != outcomeAnswer)
	below := []any{render.Context(footer)}
	first, err := e.store.firstInDirect(ctx, r)
	if err != nil {
		return post{}, err
	}
	if first {
		below, footer = append(below, render.Context(whoReads)), footer+"\n"+whoReads
	}
	if r.Retry {
		below = append(below, render.Buttons(RetryAction, render.Button{Action: RetryAction, Text: "Try again", Value: r.ID}))
	}
	state, plain, err := e.states(ctx, r)
	if err != nil {
		return post{}, err
	}
	below = append(append(below, state...), e.buttons(ctx, r, attached)...)
	return post{key: "answer:" + r.ID, event: slackapi.AnswerEvent, text: text, below: below, plain: footer + plain}, nil
}

func (e *Engine) attach(ctx context.Context, r Run) error {
	uploaded, err := e.Guard.Once(ctx, effect.Effect{Key: "answer-upload:" + r.ID, Harmless: true, Do: func(ctx context.Context) (any, error) {
		return e.Guard.Upload(ctx, r.Subject(), render.AnswerFile, []byte(r.Answer))
	}})
	if err != nil {
		return err
	}
	file := uploaded.ID
	look := func(ctx context.Context) (any, bool, error) {
		return e.Guard.Find(ctx, r.Subject(), r.SourceTS, func(m slackapi.Message) bool { return m.HasFile(file) })
	}
	_, err = e.Guard.Once(ctx, effect.Effect{Key: attachedKey(r.ID), Look: look, Do: func(ctx context.Context) (any, error) {
		if err := e.Guard.Share(ctx, r.Subject(), file, render.AnswerFile); err != nil {
			return nil, err
		}
		waiting, cancel := context.WithTimeout(ctx, fileShown)
		defer cancel()
		for range int(fileShown / time.Second) {
			if found, _, _ := look(waiting); found != nil || waiting.Err() != nil {
				break
			}
			e.Sleep(waiting, time.Second)
		}
		return "", nil
	}})
	return err
}

func (e *Engine) post(ctx context.Context, r Run, p post) (string, error) {
	origin, after := map[string]string{"run_id": r.ID}, r.SourceTS
	if p.call != "" {
		origin["call_id"] = p.call
	}
	if r.InChannel() {
		after = slackapi.Timestamp(r.CreatedAt.Add(-clocksDiffer))
	}
	sent, err := e.Guard.PostOnce(ctx, access.Post{Subject: r.Subject(), Key: p.key, Event: p.event, Origin: origin, After: after, Forms: p.forms()})
	return sent.ID, err
}

func (p post) forms() (all []access.Message) {
	for _, form := range render.Show(p.text) {
		m := access.Message{Text: form.Text}
		if form.Blocks != nil {
			m.Blocks = append(form.Blocks, p.below...)
		} else if p.plain != "" {
			m.Text += "\n\n" + p.plain
		}
		all = append(all, m)
	}
	return all
}
