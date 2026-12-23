package run

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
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
	Unasked  int
}

var Standard = Limits{Steps: 25, Work: 300 * time.Second, Parallel: 16, Unasked: 8}

const (
	lastStepNeeds = 45 * time.Second
	mostTimed     = 4
)

type Compose func(ctx context.Context, r Run, channel settings.Channel) ([]llm.Block, error)

type Budget func(ctx context.Context, r Run, channel settings.Channel) (Limits, error)

type Offer func(ctx context.Context, r Run, channel settings.Channel) (tool.Offered, error)

type Observer interface {
	Working(ctx context.Context, r Run)
	Calling(ctx context.Context, r Run, call llm.Block)
	Ended(ctx context.Context, r Run)
}

type Observers []Observer

func (all Observers) Working(ctx context.Context, r Run) {
	for _, one := range all {
		one.Working(ctx, r)
	}
}

func (all Observers) Calling(ctx context.Context, r Run, call llm.Block) {
	for _, one := range all {
		one.Calling(ctx, r, call)
	}
}

func (all Observers) Ended(ctx context.Context, r Run) {
	for _, one := range all {
		one.Ended(ctx, r)
	}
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
	Buttons    func(r Run) []any
	Limits     Limits
	Budget     Budget
	Log        *slog.Logger
	Now        func() time.Time
	Sleep      func(ctx context.Context, d time.Duration)
}

type Engine struct {
	Config
	store   store
	slots   chan struct{}
	unasked chan struct{}
	timed   chan struct{}
	group   *keyed.Group
	ask     tool.Tool
	mu      sync.Mutex
	active  map[string]*active
}

type active struct {
	run  string
	stop context.CancelFunc
}

func New(ctx context.Context, c Config) *Engine {
	e := &Engine{Config: c, store: store{c.DB}, slots: make(chan struct{}, c.Limits.Parallel), unasked: make(chan struct{}, c.Limits.Unasked), timed: make(chan struct{}, mostTimed), ask: AskUser(c.Now), active: map[string]*active{}}
	e.group = keyed.New(ctx, e.serve)
	return e
}

func (e *Engine) Wake(conversation string) { e.group.Wake(conversation) }

func (e *Engine) Wait() { e.group.Wait() }

func (e *Engine) Interrupt(ctx context.Context, r Run) {
	e.mu.Lock()
	if a := e.active[r.ConversationID]; a != nil && (a.run == "" || a.run == r.ID) {
		a.stop()
	}
	e.mu.Unlock()
	if r.State == stateDone {
		e.observer(r).Ended(ctx, r)
	}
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
	if ctx.Err() != nil || err == nil && inner.Err() == nil {
		return true
	}
	if inner.Err() == nil && !errors.Is(err, errMoved) {
		e.Log.Error("run interrupted; it continues from its last step", "run", r.ID, "conversation", conversation, "error", err)
		e.Sleep(ctx, 2*time.Second)
	}
	if ended, _ := e.store.ended(ctx, r.ID); ended {
		e.Log.Info("run withdrawn", "run", r.ID)
		e.observer(r).Ended(ctx, r)
	}
	return true
}

func (e *Engine) advance(ctx context.Context, r Run) error {
	if r.State == stateAnswered || r.State == stateAsking {
		return e.deliver(ctx, r)
	}
	var places []chan struct{}
	if r.InChannel() {
		places = append(places, e.timed)
	}
	if !r.kind().Asked {
		places = append(places, e.unasked)
	}
	for _, slots := range append(places, e.slots) {
		leave, err := enter(ctx, slots)
		if err != nil {
			return err
		}
		defer leave()
	}
	return e.work(ctx, r)
}

func enter(ctx context.Context, slots chan struct{}) (leave func(), err error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case slots <- struct{}{}:
		return func() { <-slots }, nil
	}
}

type job struct {
	Run
	channel settings.Channel
	limits  Limits
	model   llm.Model
	turns   []turn
	cut     int
	before  string
	memory  string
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
	if j.channel, err = e.permitted(ctx, j.Subject()); err != nil {
		return err
	}
	j.limits = e.Limits
	if e.Budget != nil {
		if j.limits, err = e.Budget(ctx, j.Run, j.channel); err != nil {
			return err
		}
	}
	e.observer(j.Run).Working(ctx, j.Run)
	var request []llm.Block
	if j.State == stateQueued {
		if err = e.choose(ctx, j); err != nil {
			return err
		}
		if request, err = e.Compose(ctx, j.Run, j.channel); err != nil {
			return err
		}
	}
	if j.turns, err = e.store.history(ctx, j.ConversationID); err != nil {
		return err
	}
	if j.before, err = e.store.stoppedBefore(ctx, j.Run); err != nil {
		return err
	}
	if j.memory, err = settings.Memory(ctx, e.DB, j.TeamID, j.ChannelID); err != nil {
		return err
	}
	if j.State == stateQueued {
		if err := e.begin(ctx, j, request); err != nil {
			return err
		}
	}
	j.model = e.Models.Model(j.Model)
	for err == nil && j.State == stateWorking {
		last := j.last()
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

func (e *Engine) choose(ctx context.Context, j *job) error {
	ofThread, err := e.store.modelOf(ctx, j.ConversationID)
	if err != nil {
		return err
	}
	for _, key := range []string{j.channel.Model, ofThread, j.Model} {
		if key != "" && e.Models.Model(key).Key == key {
			j.channel.Model = key
		}
	}
	j.channel.Effort = cmp.Or(j.Effort, j.channel.Effort)
	return nil
}

func (e *Engine) begin(ctx context.Context, j *job, request []llm.Block) error {
	j.Model, j.Effort = e.Models.Model(j.channel.Model).Key, j.channel.Effort
	results, err := e.leftovers(ctx, j)
	if err != nil {
		return err
	}
	replaced, err := e.store.replacedBefore(ctx, j.Run)
	if err != nil {
		return err
	}
	if replaced {
		request = append(request, llm.Block{Kind: llm.Text, Text: leftOpen})
	}
	turns := append(results, turn{Message: llm.Message{Role: llm.User, Blocks: request, Run: j.ID}})
	if err := e.store.begin(ctx, j.Run, len(j.turns), turns...); err != nil {
		return err
	}
	j.turns = append(j.turns, turns...)
	j.State = stateWorking
	return nil
}

func (e *Engine) leftovers(ctx context.Context, j *job) ([]turn, error) {
	if len(j.turns) == 0 {
		return nil, nil
	}
	last := j.last()
	open := calls(last)
	if len(open) == 0 {
		return nil, nil
	}
	known, err := e.store.results(ctx, last.Run)
	if err != nil {
		return nil, err
	}
	results := turn{Message: llm.Message{Role: llm.User, Run: last.Run}}
	for _, call := range open {
		key := j.key(call)
		result, ok := known[key]
		if !ok {
			var begun bool
			if result, begun, err = e.Dispatcher.Past(ctx, last.Run, key); err != nil {
				return nil, err
			}
			if !begun {
				result = tool.Result{Text: "There is no result: the run ended before this call did.", Error: true}
			}
		}
		results.Blocks = append(results.Blocks, answerTo(call, result))
	}
	return []turn{results}, nil
}

func (e *Engine) stop(ctx context.Context, j *job, notice string) error {
	return e.unanswered(ctx, j, outcomeStopped, notice)
}

func (e *Engine) unanswered(ctx context.Context, j *job, outcome, notice string) error {
	if j.kind().Quiet {
		e.Log.Error("run ended without an answer; nothing is posted", "run", j.ID, "trigger", j.Origin, "why", notice)
		r := j.Run
		r.Outcome, j.State = outcome, stateDone
		return e.close(ctx, r)
	}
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
	e.observer(r).Ended(ctx, r)
	return nil
}
