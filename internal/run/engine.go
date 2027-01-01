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

var (
	Standard    = Limits{Steps: 25, Work: 300 * time.Second, Parallel: 16, Unasked: 8}
	WithSandbox = Limits{Steps: 150, Work: time.Hour, Parallel: 16, Unasked: 8}
)

const (
	LastStepNeeds = 45 * time.Second
	mostInChannel = 4
)

type Compose func(ctx context.Context, r Run, channel settings.Channel) ([]llm.Block, error)

type Config struct {
	DB      *db.DB
	Guard   *access.Guard
	Models  *llm.Catalog
	Compose Compose
	Parts   []Part
	Trace   func(request llm.Request, reply llm.Reply)
	Limits  Limits
	Stage   Staging
	Log     *slog.Logger
	Now     func() time.Time
	Sleep   func(ctx context.Context, d time.Duration)
}

type Engine struct {
	Config
	store     store
	tools     *tool.Dispatcher
	slots     chan struct{}
	unasked   chan struct{}
	inChannel chan struct{}
	group     *keyed.Group
	asks      [2]tool.Tool
	mu        sync.Mutex
	active    map[string]*active
	edits     edits
}

type active struct {
	run  string
	stop context.CancelFunc
}

func New(ctx context.Context, c Config) *Engine {
	e := &Engine{Config: c, store: store{c.DB, c.full}, asks: [2]tool.Tool{AskUser(c.Now, false), AskUser(c.Now, true)}, active: map[string]*active{}, tools: &tool.Dispatcher{Guard: c.Guard, Latch: Latch(c.DB), Log: c.Log}}
	e.slots, e.unasked, e.inChannel = make(chan struct{}, c.Limits.Parallel), make(chan struct{}, c.Limits.Unasked), make(chan struct{}, mostInChannel)
	e.group = keyed.New(ctx, e.serve)
	return e
}

func (c Config) full(ctx context.Context, err error) {
	c.Log.Error("the database answers but does not store; the run waits", "error", err)
	c.Sleep(ctx, 5*time.Second)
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
		e.ended(ctx, r)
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
	e.report(ctx, everywhere)
	open, err := e.store.open(ctx)
	for _, id := range open {
		e.Wake(id)
	}
	return len(open), err
}

func (e *Engine) serve(ctx context.Context, conversation string) bool {
	e.report(ctx, conversation)
	inner, name, release := e.hold(ctx, conversation)
	defer release()
	r, found, err := e.store.next(inner, conversation)
	if err == nil && !found {
		return false
	}
	name(r.ID)
	if err == nil {
		err = e.attempt(inner, r)
	}
	if ctx.Err() != nil || err == nil && inner.Err() == nil {
		return true
	}
	if inner.Err() == nil && !errors.Is(err, errMoved) {
		e.Log.Error("run interrupted; it continues from its last step", "run", r.ID, "conversation", conversation, "error", err)
		e.Sleep(ctx, 2*time.Second)
		e.store.interrupted(ctx, r.ID)
	}
	if over, _ := e.store.over(ctx, r.ID); over {
		e.Log.Info("run withdrawn", "run", r.ID)
		e.ended(ctx, r)
	}
	return true
}

func (e *Engine) advance(ctx context.Context, r Run) error {
	if r.State == stateAnswered || r.State == stateAsking {
		return e.deliver(ctx, r)
	}
	pools := []chan struct{}{e.slots}
	if !r.kind().Asked {
		pools = []chan struct{}{e.unasked, e.slots}
	}
	if r.InChannel() {
		pools = append([]chan struct{}{e.inChannel}, pools...)
	}
	for _, pool := range pools {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case pool <- struct{}{}:
		}
		defer func() { <-pool }()
	}
	return e.work(ctx, r)
}

type job struct {
	Run
	channel settings.Channel
	stage   Stage
	model   llm.Model
	turns   []turn
	cut     int
	skills  []settings.Skill
	memory  string
	sent    llm.Sent
}

func (e *Engine) work(ctx context.Context, r Run) error {
	waited := time.Duration(0)
	for wait := 2 * time.Second; ; wait = min(wait*2, time.Minute) {
		j := &job{Run: r}
		err := e.atWork(ctx, r.ID, func() error { return e.loop(ctx, j) })
		pause := cmp.Or(slacktransport.RetryAfter(err), wait)
		if ctx.Err() != nil || !slacktransport.Unsaid(err) || waited+pause > keepAnswer {
			return e.settle(ctx, j, err)
		}
		e.Log.Warn("run waits: slack does not say who may use the bot", "run", r.ID, "error", err, "retry_in", pause)
		e.Sleep(ctx, pause)
		waited += pause
		if r, err = e.reread(ctx, r); err != nil || !r.underWay() {
			return err
		}
		r.worked = j.worked
	}
}

func (e *Engine) atWork(ctx context.Context, run string, do func() error) error {
	if err := e.store.insist(ctx, func() error { return e.store.atWork(ctx, run, true) }); err != nil {
		return err
	}
	defer e.store.atWork(context.WithoutCancel(ctx), run, false)
	return do()
}

func (e *Engine) reread(ctx context.Context, r Run) (Run, error) {
	now, found, err := e.store.next(ctx, r.ConversationID)
	if err != nil || !found || now.ID != r.ID {
		return now, errors.Join(err, errMoved)
	}
	return now, nil
}

func (e *Engine) settle(ctx context.Context, j *job, err error) error {
	if err == nil || ctx.Err() != nil {
		return err
	}
	if access.IsDenied(err) {
		e.Log.Info("run ended without a post", "run", j.ID, "reason", err)
		return e.withhold(ctx, j.Run, outcomeCanceled, err)
	}
	failure, model := errors.AsType[*llm.Failure](err)
	_, slack := errors.AsType[*slacktransport.Error](err)
	unstorable := db.Refuses(err)
	if !model && !slack && !unstorable {
		return err
	}
	if model {
		e.Log.Error("run failed", "run", j.ID, "status", failure.Status, "reason", failure.Reason)
	} else if unstorable {
		e.Log.Error("run failed; the database refuses to store it", "run", j.ID, "error", err)
	} else {
		e.Log.Error("run failed; slack does not confirm the access", "run", j.ID, "error", err)
	}
	return e.unanswered(ctx, j, outcomeFailed, noticeFailed)
}

func (e *Engine) loop(ctx context.Context, j *job) error {
	var err error
	if j.channel, err = e.Guard.DuringRun(ctx, j.Subject()); err != nil {
		return err
	}
	if j.before, err = e.store.stoppedBefore(ctx, j.Run); err != nil {
		return err
	}
	if err = e.choose(ctx, j); err != nil {
		return err
	}
	if err = e.enter(ctx, j); err != nil {
		return err
	}
	e.working(ctx, j.Run)
	var request []llm.Block
	if j.State == stateQueued {
		readBy := j.channel
		readBy.Model = j.Model
		if request, err = e.Compose(ctx, j.Run, readBy); err != nil {
			return err
		}
	}
	if j.turns, err = e.store.history(ctx, j.ConversationID); err != nil {
		return err
	}
	if !j.Apart() && !j.Direct() {
		if j.memory, err = settings.Memory(ctx, e.DB, j.TeamID, j.ChannelID); err != nil {
			return err
		}
	}
	if j.State == stateQueued {
		if err := e.begin(ctx, j, request); err != nil {
			return err
		}
	}
	for j.State == stateWorking {
		if err = e.enter(ctx, j); err != nil {
			return err
		}
		last := j.last()
		switch {
		case last.Role == llm.Assistant && last.stop == llm.StopCalls:
			err = e.callTools(ctx, j, last)
		case last.Role == llm.User || last.stop == llm.StopPause:
			err = e.callModel(ctx, j)
		default:
			err = e.conclude(ctx, j, last)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) choose(ctx context.Context, j *job) error {
	ofThread, err := e.store.modelOf(ctx, j.ConversationID)
	if err != nil {
		return err
	}
	ofRun := ""
	if j.State == stateQueued {
		ofRun, j.Model = j.Model, ""
	}
	for _, key := range []string{j.channel.Model, ofThread, ofRun} {
		if key != "" && e.Models.Model(key).Key == key {
			j.channel.Model = key
		}
	}
	j.channel.Effort = cmp.Or(j.Effort, j.channel.Effort)
	return nil
}

func (e *Engine) begin(ctx context.Context, j *job, request []llm.Block) error {
	j.Effort = j.channel.Effort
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
			if result, begun, err = e.tools.Past(ctx, last.Run, key); err != nil {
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
	answer, found, err := e.answerInHand(ctx, j)
	if err != nil {
		return err
	}
	if found {
		j.declined = false
		e.Log.Warn("the second try brought no answer; the first is posted", "run", j.ID, "why", notice)
		return e.finish(ctx, j, outcomeAnswer, answer)
	}
	j.Retry = j.kind().Retry
	return e.finish(ctx, j, outcome, j.goesOn(notice))
}

func (r Run) goesOn(notice string) string {
	if r.kind().Retry {
		return notice + "\n\n" + retryHint
	}
	return notice
}

func (e *Engine) finish(ctx context.Context, j *job, outcome, answer string) (err error) {
	if outcome == outcomeAnswer {
		if answer, err = e.withCount(ctx, j.Run, answer); err != nil {
			return err
		}
	}
	j.Outcome, j.Answer = outcome, answer
	if err := e.store.answered(ctx, j.Run); err != nil {
		return err
	}
	j.State = stateAnswered
	return nil
}

func (e *Engine) close(ctx context.Context, r Run) error {
	if err := e.store.done(ctx, r, e.Now()); err != nil {
		return err
	}
	r.State = stateDone
	e.ended(ctx, r)
	return nil
}
