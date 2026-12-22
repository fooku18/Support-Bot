package tool

import "context"

type Question struct {
	Text     string   `json:"text"`
	Choices  []string `json:"choices,omitempty"`
	Approval bool     `json:"approval,omitempty"`
}

type Answer struct {
	By   string `json:"by"`
	Text string `json:"text"`
}

func Asking[In any](s Spec, ask func(ctx context.Context, r Request, in In) (*Question, error), run func(ctx context.Context, r Request, in In) (Result, error)) Tool {
	t := New(s, run)
	t.ask = typed(func(ctx context.Context, r Request, in In) (Result, error) {
		question, err := ask(ctx, r, in)
		return Result{Ask: question}, err
	})
	return t
}
