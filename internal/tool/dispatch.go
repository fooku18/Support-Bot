package tool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/redact"
)

const (
	maxText      = 48_000
	longestRead  = 60 * time.Second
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
	return clean(failure("There is no tool named %q here now. Use another one, or go on without it.", name)), nil
}

func (d *Dispatcher) call(ctx context.Context, t Tool, r Request) (Result, error) {
	if err := t.Input.Check(r.Input); err != nil {
		return clean(failure("The call was not made: %v.", err)), nil
	}
	if !t.Public {
		if err := d.Latch(ctx, r.Conversation); err != nil {
			return Result{}, fmt.Errorf("mark the conversation as private: %w", err)
		}
	}
	do := d.read
	if t.Writes {
		do = d.write
	}
	result, err := do(ctx, t, r)
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil {
		d.failed(t, r, err)
		result = failure("%v", err)
	}
	return clean(result), nil
}

func (d *Dispatcher) failed(t Tool, r Request, err error) {
	log := d.Log.With("tool", t.Name, "run", r.Run)
	if c, ok := errors.AsType[*crash](err); ok {
		log.Error("tool crashed", "cause", redact.Secrets(fmt.Sprint(c.cause)), "stack", string(c.stack))
		return
	}
	log.Warn("tool failed", "error", redact.Secrets(err.Error()))
}

func (t Tool) within(ctx context.Context, limit time.Duration, r Request) (Result, error) {
	if t.Longest > 0 {
		limit = t.Longest
	}
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	result, err := safely(func() (Result, error) { return t.run(limited, r) })
	if err != nil && ctx.Err() == nil && errors.Is(limited.Err(), context.DeadlineExceeded) {
		err = fmt.Errorf("the call was stopped because it took longer than %s; ask for less, or try again later: %w", limit, err)
	}
	return result, err
}

func (d *Dispatcher) read(ctx context.Context, t Tool, r Request) (Result, error) {
	return t.within(ctx, longestRead, r)
}

func (d *Dispatcher) write(ctx context.Context, t Tool, r Request) (Result, error) {
	outcome, err := d.Effects.Once(ctx, effect.Effect{
		Key: "tool:" + r.Run + ":" + r.Call,
		Do: func(ctx context.Context) (any, error) {
			result, err := t.within(context.WithoutCancel(ctx), longestWrite, r)
			return clean(result), err
		},
	})
	if outcome.State == effect.Uncertain {
		if err != nil {
			d.failed(t, r, err)
		}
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

func clean(r Result) Result {
	text := strings.ToValidUTF8(strings.ReplaceAll(r.Text, "\x00", "\uFFFD"), "\uFFFD")
	if isDocument(text) {
		text = string(redact.JSON(json.RawMessage(text)))
	} else {
		text = redact.Secrets(text)
	}
	r.Text = bound(text)
	return r
}

func isDocument(text string) bool {
	start := strings.TrimSpace(text)
	return (strings.HasPrefix(start, "{") || strings.HasPrefix(start, "[")) && json.Valid([]byte(text))
}

func bound(text string) string {
	if len(text) <= maxText {
		return text
	}
	note := func(cut int) string {
		return fmt.Sprintf("\n[cut: %d more bytes. Ask for less, for example with a narrower query.]", len(text)-cut)
	}
	cut := maxText - len(note(0))
	for !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut] + note(cut)
}
