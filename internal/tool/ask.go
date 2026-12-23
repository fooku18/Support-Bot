package tool

import (
	"context"
	"encoding/json"
)

type Question struct {
	Text     string          `json:"text"`
	Choices  []string        `json:"choices,omitempty"`
	Approval bool            `json:"approval,omitempty"`
	Holds    bool            `json:"holds,omitempty"`
	Frozen   json.RawMessage `json:"frozen,omitempty"`
}

type Answer struct {
	By      string `json:"by"`
	Text    string `json:"text"`
	Pressed bool   `json:"pressed,omitempty"`
}

func Asking[In any](s Spec, ask func(ctx context.Context, r Request, in In) (*Question, error), run func(ctx context.Context, r Request, in In) (Result, error)) Tool {
	t := New(s, run)
	t.ask = typed(func(ctx context.Context, r Request, in In) (Result, error) {
		question, err := ask(ctx, r, in)
		return Result{Ask: question}, err
	})
	return t
}
