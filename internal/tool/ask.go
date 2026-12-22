package tool

import (
	"context"
	"errors"

	"lumi/internal/effect"
)

type Question struct {
	Text    string   `json:"text"`
	Choices []string `json:"choices,omitempty"`
}

type Answer struct {
	By     string `json:"by"`
	Text   string `json:"text"`
	Button bool   `json:"button,omitempty"`
}

func Asking[In any](s Spec, ask func(ctx context.Context, r Request, in In) (*Question, error), run func(ctx context.Context, r Request, in In) (Result, error)) Tool {
	t := New(s, run)
	t.ask = typed(ask)
	return t
}

func (d *Dispatcher) Outcome(ctx context.Context, run, call string) (Result, error) {
	never := errors.New("the call was not made")
	outcome, err := d.Effects.Once(ctx, effect.Effect{Key: effectKey(run, call), Do: func(context.Context) (any, error) {
		return nil, effect.NotDone(never)
	}})
	if errors.Is(err, never) {
		return failure("There is no result: the run ended before this call did."), nil
	}
	return settled(outcome, err)
}
