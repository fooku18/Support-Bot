package run

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/keyed"
	"lumi/internal/llm"
	"lumi/internal/settings"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

type Limits struct {
	Steps    int
	Work     time.Duration
	Parallel int
}

var Standard = Limits{Steps: 25, Work: 300 * time.Second, Parallel: 16}

const lastStepNeeds = 45 * time.Second

type Compose func(ctx context.Context, r Run, channel settings.Channel) ([]llm.Block, error)

type Offer func(ctx context.Context, r Run, channel settings.Channel, history []llm.Message) ([]tool.Tool, error)

type Observer interface {
	Working(ctx context.Context, r Run)
	Calling(ctx context.Context, r Run, call llm.Block)
	Ended(ctx context.Context, r Run)
}

type Config struct {
	DB         *db.DB
	Guard      *access.Guard
	Models     *llm.Catalog
	Dispatcher *tool.Dispatcher
	Effects    *effect.Store
	Compose    Compose
	Offer      Offer
	Observer   Observer
	Limits     Limits
	Log        *slog.Logger
	Now        func() time.Time
	Sleep      func(ctx context.Context, d time.Duration)
}

type Engine struct {
	Config
	store  store
	slots  chan struct{}
	group  *keyed.Group
	ask    tool.Tool
	mu     sync.Mutex
	active map[string]*active
}

type active struct {
	run  string
	stop context.CancelFunc
}

func New(ctx context.Context, c Config) *Engine {
	e := &Engine{Config: c, store: store{c.DB}, slots: make(chan struct{}, c.Limits.Parallel), ask: AskUser(c.Now), active: map[string]*active{}}
	e.group = keyed.New(ctx, e.serve)
	return e
}

func (e *Engine) Wake(conversation string) { e.group.Wake(conversation) }

func (e *Engine) Wait() { e.group.Wait() }

func (e *Engine) Interrupt(r Run) {
	e.mu.Lock()
	if a := e.active[r.ConversationID]; a != nil && (a.run == "" || a.run == r.ID) {
		a.stop()
	}
	e.mu.Unlock()
	e.Wake(r.ConversationID)
}

func (e *Engine) hold(ctx context.Context, conversation string) (inner context.Context, name func(run string), release func()) {
	inner, stop := context.WithCancel(ctx)
	a := &active{stop: stop}
	set := func(change func()) {
		e.mu.Lock()
		defer e.mu.Unlock()
		change()
	}
	set(func() { e.active[conversation] = a })
	return inner, func(run string) { set(func() { a.run = run }) }, func() {
		set(func() { delete(e.active, conversation) })
		stop()
	}
}

func (e *Engine) Recover(ctx context.Context) (int, error) {
	open, err := e.store.open(ctx)
	for _, id := range open {
		e.Wake(id)
	}
	return len(open), err
}

func (e *Engine) serve(ctx context.Context, conversation string) bool {
	inner, name, release := e.hold(ctx, conversation)
	defer release()
	r, found, err := e.store.next(inner, conversation)
	if err == nil && !found {
		return false
	}
	name(r.ID)
	if err == nil {
		err = e.advance(inner, r)
	}
	switch {
	case ctx.Err() != nil || err == nil:
	case inner.Err() != nil || errors.Is(err, errMoved):
		if ended, _ := e.store.ended(ctx, r.ID); ended {
			e.Log.Info("run withdrawn", "run", r.ID)
			e.Observer.Ended(ctx, r)
		}
	default:
		e.Log.Error("run interrupted; it continues from its last step", "run", r.ID, "conversation", conversation, "error", err)
		e.Sleep(ctx, 2*time.Second)
	}
	return true
}

func (e *Engine) advance(ctx context.Context, r Run) error {
	if r.State == stateAnswered || r.State == stateAsking {
		return e.deliver(ctx, r)
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case e.slots <- struct{}{}:
	}
	defer func() { <-e.slots }()
	return e.work(ctx, r)
}

type job struct {
	Run
	channel settings.Channel
	model   llm.Model
	turns   []turn
	before  string
}

func (j *job) messages() []llm.Message {
	out := make([]llm.Message, 0, len(j.turns))
	for _, t := range j.turns {
		out = append(out, t.Message)
	}
	return out
}

func (e *Engine) work(ctx context.Context, r Run) error {
	j := &job{Run: r}
	e.Observer.Working(ctx, r)
	err := e.loop(ctx, j)
	if err == nil || ctx.Err() != nil {
		return err
	}
	if access.IsDenied(err) {
		e.Log.Info("run ended without a post", "run", j.ID, "reason", err)
		j.Outcome = outcomeCanceled
		return e.close(ctx, j.Run)
	}
	failure, model := errors.AsType[*llm.Failure](err)
	_, slack := errors.AsType[*slacktransport.Error](err)
	if !model && !slack {
		return err
	}
	if model {
		e.Log.Error("run failed", "run", j.ID, "status", failure.Status, "reason", failure.Reason)
	} else {
		e.Log.Error("run failed; slack does not confirm the access", "run", j.ID, "error", err)
	}
	return e.unanswered(ctx, j, outcomeFailed, noticeFailed)
}

func (e *Engine) loop(ctx context.Context, j *job) error {
	var err error
	if j.channel, err = e.permitted(ctx, j.subject()); err != nil {
		return err
	}
	if j.turns, err = e.store.history(ctx, j.ConversationID); err != nil {
		return err
	}
	if j.before, err = e.store.stoppedBefore(ctx, j.Run); err != nil {
		return err
	}
	if j.State == stateQueued {
		if err := e.begin(ctx, j); err != nil {
			return err
		}
	}
	j.model = e.Models.Model(j.Model)
	for err == nil && j.State == stateWorking {
		last := j.turns[len(j.turns)-1]
		switch {
		case last.Role == llm.Assistant && last.stop == llm.StopCalls:
			err = e.callTools(ctx, j, last)
		case last.Role == llm.User || last.stop == llm.StopPause:
			err = e.callModel(ctx, j)
		default:
			err = e.conclude(ctx, j, last)
		}
	}
	return err
}

func (e *Engine) permitted(ctx context.Context, s access.Subject) (settings.Channel, error) {
	waits := []time.Duration{2 * time.Second, 5 * time.Second, 15 * time.Second}
	for attempt := 0; ; attempt++ {
		channel, err := e.Guard.DuringRun(ctx, s)
		if _, slack := errors.AsType[*slacktransport.Error](err); !slack || attempt == len(waits) {
			return channel, err
		}
		e.Sleep(ctx, waits[attempt])
	}
}

func (e *Engine) begin(ctx context.Context, j *job) error {
	model := e.Models.Model(j.channel.Model)
	j.Model, j.Effort = model.Key, j.channel.Effort
	blocks, err := e.Compose(ctx, j.Run, j.channel)
	if err != nil {
		return err
	}
	results, err := e.leftovers(ctx, j)
	if err != nil {
		return err
	}
	t := turn{Message: llm.Message{Role: llm.User, Blocks: append(results, blocks...)}, run: j.ID}
	if err := e.store.begin(ctx, j.Run, len(j.turns), t); err != nil {
		return err
	}
	j.turns = append(j.turns, t)
	j.State = stateWorking
	return nil
}

func (e *Engine) leftovers(ctx context.Context, j *job) ([]llm.Block, error) {
	if len(j.turns) == 0 {
		return nil, nil
	}
	last := j.turns[len(j.turns)-1]
	known, err := e.store.results(ctx, last.run)
	if err != nil {
		return nil, err
	}
	var out []llm.Block
	for _, call := range calls(last) {
		result, ok := known[call.ID]
		if !ok {
			if result, err = e.Dispatcher.Outcome(ctx, last.run, call.ID); err != nil {
				return nil, err
			}
		}
		out = append(out, answerTo(call, result))
	}
	return out, nil
}

func answerTo(call llm.Block, r tool.Result) llm.Block {
	return llm.Block{Kind: llm.Result, ID: call.ID, Name: call.Name, Text: r.Text, Error: r.Error}
}

func (e *Engine) offer(ctx context.Context, j *job) ([]tool.Tool, error) {
	offered, err := e.Offer(ctx, j.Run, j.channel, j.messages())
	if err != nil {
		return nil, err
	}
	offered = slices.Clone(offered)
	if j.kind().Asks {
		offered = append(offered, e.ask)
	}
	if j.before != "" {
		offered = slices.DeleteFunc(offered, func(t tool.Tool) bool { return t.Writes })
	}
	return offered, nil
}

func (e *Engine) callModel(ctx context.Context, j *job) error {
	if j.turns[len(j.turns)-1].Role == llm.User {
		t, err := e.store.corrections(ctx, j.Run, len(j.turns))
		if err != nil {
			return err
		}
		if len(t.Blocks) > 0 {
			e.Log.Info("corrections read", "run", j.ID, "count", len(t.Blocks))
			j.turns = append(j.turns, t)
		}
	}
	left := e.Limits.Work - j.worked
	if j.Steps >= e.Limits.Steps {
		return e.stop(ctx, j, fmt.Sprintf(noticeSteps, e.Limits.Steps))
	}
	if left <= 0 {
		return e.stop(ctx, j, noticeTime)
	}
	request := llm.Request{
		System:  instructions(e.Limits, j.channel.Instructions, j.before),
		NoTools: j.Steps == e.Limits.Steps-1 || left < min(lastStepNeeds, e.Limits.Work/2),
		Effort:  j.Effort,
	}
	request.Messages = j.messages()
	offered, err := e.offer(ctx, j)
	if err != nil {
		return err
	}
	for _, t := range offered {
		request.Tools = append(request.Tools, llm.ToolDef{Name: t.Name, Description: t.Description, Input: t.Input})
	}
	if _, err := e.permitted(ctx, j.subject()); err != nil {
		return err
	}
	start := e.Now()
	limited, cancel := context.WithTimeout(ctx, left)
	reply, err := e.Models.Send(limited, j.model, request)
	cancel()
	j.worked += e.Now().Sub(start)
	if err != nil {
		if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
			return e.stop(ctx, j, noticeTime)
		}
		return err
	}
	j.Steps++
	t := turn{Message: llm.Message{Role: llm.Assistant, Blocks: reply.Blocks}, run: j.ID, stop: reply.Stop}
	e.Log.Info("model step", "run", j.ID, "step", j.Steps, "model", j.model.Key, "stop", reply.Stop, "input", reply.Usage.Input, "output", reply.Usage.Output, "cache_read", reply.Usage.CacheRead, "cache_write", reply.Usage.CacheWrite, "ms", e.Now().Sub(start).Milliseconds())
	if len(calls(t)) == 0 && t.stop == llm.StopCalls {
		t.stop = llm.StopEnd
	}
	if len(t.Blocks) == 0 || (len(calls(t)) > 0 && t.stop != llm.StopCalls) {
		return e.conclude(ctx, j, t)
	}
	if err := e.store.step(ctx, j.Run, len(j.turns), t); err != nil {
		return err
	}
	j.turns = append(j.turns, t)
	return nil
}

func calls(t turn) []llm.Block {
	var out []llm.Block
	for _, b := range t.Blocks {
		if b.Kind == llm.Call {
			out = append(out, b)
		}
	}
	return out
}

func (e *Engine) callTools(ctx context.Context, j *job, last turn) error {
	known, err := e.store.results(ctx, j.ID)
	if err != nil {
		return err
	}
	answer := turn{Message: llm.Message{Role: llm.User}, run: j.ID}
	start := e.Now()
	offered, err := e.offer(ctx, j)
	if err != nil {
		return err
	}
	for _, call := range calls(last) {
		result, ok := known[call.ID]
		if !ok {
			if result, err = e.callTool(ctx, j, offered, call); err != nil {
				return err
			}
			if result.Ask != nil {
				j.worked += e.Now().Sub(start)
				start = e.Now()
				asked, err := e.store.ask(ctx, j.Run, call.ID, *result.Ask)
				if err != nil {
					return err
				}
				if asked {
					j.State = stateAsking
					e.Observer.Ended(ctx, j.Run)
					return nil
				}
				result = tool.Result{Text: occupied, Error: true}
			}
			if err := e.store.saveResult(ctx, j.ID, call.ID, result); err != nil {
				return err
			}
		}
		answer.Blocks = append(answer.Blocks, answerTo(call, result))
	}
	j.worked += e.Now().Sub(start)
	if err := e.store.step(ctx, j.Run, len(j.turns), answer); err != nil {
		return err
	}
	j.turns = append(j.turns, answer)
	return nil
}

func (e *Engine) callTool(ctx context.Context, j *job, offered []tool.Tool, call llm.Block) (tool.Result, error) {
	if call.Error {
		return tool.Result{Text: "The call was not made: its input was not valid JSON.", Error: true}, nil
	}
	if _, err := e.permitted(ctx, j.subject()); err != nil {
		return tool.Result{}, err
	}
	e.Observer.Calling(ctx, j.Run, call)
	asked, err := e.store.question(ctx, j.ID, call.ID)
	if err != nil {
		return tool.Result{}, err
	}
	result, err := e.Dispatcher.Call(ctx, offered, call.Name, tool.Request{
		Subject: j.subject(), Run: j.ID, Conversation: j.ConversationID, Call: call.ID, Input: call.Input, Answer: asked.Answer,
	})
	if err == nil && asked.Answer != nil {
		e.showAnswer(ctx, j.Run, asked)
	}
	return result, err
}

func (e *Engine) conclude(ctx context.Context, j *job, last turn) error {
	text := llm.JoinText(last.Blocks)
	switch {
	case last.stop == llm.StopEnd && text == "" && j.kind().Silent:
		j.Outcome = outcomeSilent
		return e.close(ctx, j.Run)
	case last.stop == llm.StopLength:
		return e.stop(ctx, j, noticeLength)
	case last.stop == llm.StopRefuse:
		return e.stop(ctx, j, noticeRefused)
	case last.stop != llm.StopEnd || text == "":
		return e.stop(ctx, j, noticeEmpty)
	}
	return e.finish(ctx, j, outcomeAnswer, text)
}

func (e *Engine) stop(ctx context.Context, j *job, notice string) error {
	return e.unanswered(ctx, j, outcomeStopped, notice)
}

func (e *Engine) unanswered(ctx context.Context, j *job, outcome, notice string) error {
	if j.Retry = j.kind().Retry; j.Retry {
		notice += "\n\n" + retryHint
	}
	return e.finish(ctx, j, outcome, notice)
}

func (e *Engine) finish(ctx context.Context, j *job, outcome, answer string) error {
	j.Outcome, j.Answer = outcome, answer
	if err := e.store.answered(ctx, j.Run); err != nil {
		return err
	}
	j.State = stateAnswered
	return nil
}

func (e *Engine) close(ctx context.Context, r Run) error {
	if err := e.store.done(ctx, r); err != nil {
		return err
	}
	r.State = stateDone
	e.Observer.Ended(ctx, r)
	return nil
}
