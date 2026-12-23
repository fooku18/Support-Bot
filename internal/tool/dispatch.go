package tool

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"lumi/internal/access"
	"lumi/internal/crash"
	"lumi/internal/effect"
	"lumi/internal/redact"
)

const (
	maxText      = 48_000
	maxInScript  = 512 << 10
	longestRead  = 60 * time.Second
	longestWrite = 2 * time.Minute
)

type Dispatcher struct {
	Guard *access.Guard
	Latch func(ctx context.Context, conversation string) error
	Log   *slog.Logger
}

func (d *Dispatcher) Call(ctx context.Context, offered []Tool, name string, r Request) (Result, error) {
	if _, err := d.Guard.DuringRun(ctx, r.Subject); err != nil {
		return Result{}, err
	}
	r.dispatcher = d
	i := slices.IndexFunc(offered, func(t Tool) bool { return t.Name == name })
	if i < 0 || offered[i].Writes && !offered[i].Stepwise {
		unsure := ""
		if i >= 0 {
			unsure = offered[i].Unsure
		}
		if past, begun, err := d.past(ctx, r.Run, r.Call, unsure); err != nil || begun {
			return past, err
		}
	}
	if i < 0 && name == "web_search" {
		return refusal("Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest."), nil
	}
	if i < 0 {
		return refusal("There is no tool named %q here now. Use another one, or go on without it.", name), nil
	}
	start := time.Now()
	result, err := d.call(ctx, offered[i], r)
	if err == nil {
		d.Log.Info("tool call", "run", r.Run, "tool", name, "failed", result.Error, "bytes", len(result.Text), "ms", time.Since(start).Milliseconds())
	}
	return result, err
}

func (d *Dispatcher) Past(ctx context.Context, run, call string) (result Result, begun bool, err error) {
	return d.past(ctx, run, call, "")
}

func (d *Dispatcher) past(ctx context.Context, run, call, unsure string) (result Result, begun bool, err error) {
	past, begun, err := d.Guard.Effects.Recall(ctx, key(run, call))
	if err != nil || !begun {
		return Result{}, false, err
	}
	result, err = told(past, unsure)
	return result, true, err
}

func (d *Dispatcher) call(ctx context.Context, t Tool, r Request) (Result, error) {
	if err := t.Input.Check(r.Input); err != nil {
		return refusal("The call was not made: %v.", err), nil
	}
	if !t.Public {
		if err := d.Latch(ctx, r.Conversation); err != nil {
			return Result{}, fmt.Errorf("mark the conversation as private: %w", err)
		}
	}
	if t.ask != nil && r.Answer == nil {
		if result, err := t.within(ctx, longestRead, t.ask, r); err != nil || result.Ask != nil {
			return d.ended(ctx, t, r, result, err)
		}
	}
	if r.declined() {
		d.Log.Info("the requester did not press", "button", r.Asked.Press, "about", r.Asked.About, "channel", r.Channel, "requester", r.User, "run", r.Run, "call", r.Call, "tool", t.Name)
		return r.clean(r.otherwise()), nil
	}
	if t.Writes {
		return d.write(ctx, t, r)
	}
	result, err := t.within(ctx, longestRead, t.run, r)
	return d.ended(ctx, t, r, result, err)
}

func (d *Dispatcher) ended(ctx context.Context, t Tool, r Request, result Result, err error) (Result, error) {
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil {
		return d.failed(t, r, err), nil
	}
	return r.clean(result), nil
}

func (d *Dispatcher) failed(t Tool, r Request, err error) Result {
	log := d.Log.With("tool", t.Name, "run", r.Run)
	if crash.Of(err) != nil {
		log.Error("tool crashed", "error", err)
		return failure("the tool crashed; this is a bug of the bot, so the same call will fail again")
	}
	log.Warn("tool failed", "error", err)
	return r.clean(failure("%v", err))
}

func (t Tool) within(ctx context.Context, limit time.Duration, do function, r Request) (Result, error) {
	if t.Longest > 0 {
		limit = t.Longest
	}
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	result, err := crash.Safely(func() (Result, error) { return do(limited, r) })
	if err != nil && ctx.Err() == nil && errors.Is(limited.Err(), context.DeadlineExceeded) {
		err = fmt.Errorf("the call was stopped because it took longer than %s; ask for less, or try again later: %w", limit, err)
	}
	return result, err
}

func key(run, call string) string { return "tool:" + run + ":" + call }

func (d *Dispatcher) write(ctx context.Context, t Tool, r Request) (Result, error) {
	var refused *Result
	outcome, err := d.Guard.Effects.Once(ctx, effect.Effect{
		Key: key(r.Run, r.Call), Harmless: t.Stepwise,
		Do: func(ctx context.Context) (any, error) {
			if !t.Stepwise {
				ctx = context.WithoutCancel(ctx)
			}
			result, err := t.within(ctx, longestWrite, t.run, r)
			if err != nil {
				why := d.failed(t, r, err)
				refused = &why
			}
			return clean(result), err
		},
	})
	if t.Stepwise && ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if refused != nil && outcome.State != effect.Uncertain {
		return *refused, nil
	}
	if err != nil && refused == nil {
		return Result{}, err
	}
	return told(outcome, t.Unsure)
}

func (r Request) Once(ctx context.Context, s Spec, do func(ctx context.Context) (Result, error)) (Result, error) {
	return r.dispatcher.write(ctx, Tool{Spec: s, run: func(ctx context.Context, _ Request) (Result, error) { return do(ctx) }}, r)
}

const cutOff = "It is unknown whether this took effect: the call was cut off. Do not repeat it. Check the current state, or tell the requester that it is unknown."

func told(outcome effect.Outcome, unsure string) (Result, error) {
	if outcome.State == effect.Uncertain {
		return failure("%s", cmp.Or(unsure, cutOff)), nil
	}
	var result Result
	err := json.Unmarshal(outcome.Result, &result)
	return clean(result), err
}

var errNotDone = errors.New("nothing was changed")

func NotDone(format string, args ...any) error {
	return effect.NotDone(fmt.Errorf(format+" (%w)", append(args, errNotDone)...))
}

func failure(format string, args ...any) Result {
	return Result{Text: fmt.Sprintf(format, args...), Error: true}
}

func refusal(format string, args ...any) Result {
	r := clean(failure(format, args...))
	r.Refused = true
	return r
}

func (r Request) clean(result Result) Result {
	if !r.Script {
		return clean(result)
	}
	if result.Ask != nil {
		return refusal("This tool has to ask a person first, which a script cannot wait for. Call it directly.")
	}
	if result.Text = harmless(result.Text); len(result.Text) > maxInScript {
		return refusal("a read result may hold at most %d bytes; read less", maxInScript)
	}
	return result
}

func clean(r Result) Result {
	r.Text = bound(harmless(r.Text))
	if r.Ask != nil {
		q := *r.Ask
		q.Text, q.Choices, q.Approval = harmless(q.Text), nil, q.Approval || q.Press != ""
		for _, choice := range r.Ask.Choices {
			q.Choices = append(q.Choices, harmless(choice))
		}
		r.Ask = &q
	}
	return r
}

func harmless(text string) string {
	return redact.Text(strings.ToValidUTF8(strings.ReplaceAll(text, "\x00", "\uFFFD"), "\uFFFD"))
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
