package tool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"
	"unicode/utf8"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/redact"
	"lumi/internal/schema"
)

type Spec struct {
	Name        string
	Description string
	Input       schema.Schema
	Writes      bool
	Public      bool
}

type Request struct {
	access.Subject
	Run          string
	Conversation string
	Call         string
	Input        json.RawMessage
	Answer       *Answer
}

type Result struct {
	Text  string    `json:"text"`
	Error bool      `json:"error,omitempty"`
	Ask   *Question `json:"-"`
}

type Tool struct {
	Spec
	ask func(ctx context.Context, r Request) (*Question, error)
	run func(ctx context.Context, r Request) (Result, error)
}

func New[In any](s Spec, run func(ctx context.Context, r Request, in In) (Result, error)) Tool {
	return Tool{Spec: s, run: typed(run)}
}

func typed[In, Out any](f func(ctx context.Context, r Request, in In) (Out, error)) func(ctx context.Context, r Request) (Out, error) {
	return func(ctx context.Context, r Request) (Out, error) {
		var in In
		if len(r.Input) > 0 {
			if err := json.Unmarshal(r.Input, &in); err != nil {
				var none Out
				return none, fmt.Errorf("the input does not fit: %w", err)
			}
		}
		return f(ctx, r, in)
	}
}

const (
	maxText      = 48_000
	longestWrite = 2 * time.Minute
)

type Dispatcher struct {
	Guard   *access.Guard
	Effects *effect.Store
	Latch   func(ctx context.Context, conversation string) error
	Log     *slog.Logger
}

func (d *Dispatcher) Call(ctx context.Context, offered []Tool, name string, r Request) (Result, error) {
	if _, err := d.Guard.DuringRun(ctx, r.Subject); err != nil {
		return Result{}, err
	}
	for _, t := range offered {
		if t.Name == name {
			return d.call(ctx, t, r)
		}
	}
	return failure("There is no tool named %q here.", name), nil
}

func (d *Dispatcher) call(ctx context.Context, t Tool, r Request) (Result, error) {
	if err := t.Input.Check(r.Input); err != nil {
		return failure("The call was not made: %v.", err), nil
	}
	if !t.Public {
		if err := d.Latch(ctx, r.Conversation); err != nil {
			return Result{}, fmt.Errorf("mark the conversation as private: %w", err)
		}
	}
	result, err := d.run(ctx, t, r)
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil {
		d.Log.Warn("tool failed", "tool", t.Name, "run", r.Run, "error", redact.Secrets(err.Error()))
		result = failure("%v", err)
	}
	return clean(result), nil
}

func clean(r Result) Result {
	r.Text = bound(redact.Secrets(r.Text))
	return r
}

func (d *Dispatcher) run(ctx context.Context, t Tool, r Request) (Result, error) {
	if t.ask != nil && r.Answer == nil {
		if question, err := t.ask(ctx, r); question != nil || err != nil {
			return Result{Ask: question}, err
		}
	}
	if !t.Writes {
		return t.run(ctx, r)
	}
	return settled(d.Effects.Once(ctx, effect.Effect{
		Key: effectKey(r.Run, r.Call),
		Do: func(ctx context.Context) (any, error) {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), longestWrite)
			defer cancel()
			return t.run(ctx, r)
		},
	}))
}

func effectKey(run, call string) string { return "tool:" + run + ":" + call }

func settled(outcome effect.Outcome, err error) (Result, error) {
	if outcome.State == effect.Uncertain {
		return failure("It is unknown whether this took effect: the call was cut off. Do not repeat it. Check the current state, or tell the requester that it is unknown."), nil
	}
	if err != nil {
		return Result{}, err
	}
	var result Result
	return result, json.Unmarshal(outcome.Result, &result)
}

var ErrNotDone = errors.New("nothing was changed")

func NotDone(format string, args ...any) error {
	return effect.NotDone(fmt.Errorf(format+" (%w)", append(args, ErrNotDone)...))
}

func failure(format string, args ...any) Result {
	return Result{Text: fmt.Sprintf(format, args...), Error: true}
}

func bound(text string) string {
	if len(text) <= maxText {
		return text
	}
	cut := maxText
	for !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut] + fmt.Sprintf("\n[cut: %d more bytes. Ask for less, for example with a narrower query.]", len(text)-cut)
}
