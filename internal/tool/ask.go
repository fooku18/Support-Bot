package tool

import (
	"context"
	"encoding/json"

	"lumi/internal/render"
)

const mostOfAnswer = 500

type Question struct {
	Text      string          `json:"text"`
	Choices   []string        `json:"choices,omitempty"`
	Approval  bool            `json:"approval,omitempty"`
	Holds     bool            `json:"holds,omitempty"`
	Plan      bool            `json:"plan,omitempty"`
	Press     string          `json:"press,omitempty"`
	About     string          `json:"about,omitempty"`
	Change    string          `json:"change,omitempty"`
	Edition   int             `json:"edition,omitempty"`
	Otherwise Result          `json:"otherwise,omitzero"`
	Frozen    json.RawMessage `json:"frozen,omitempty"`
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

func (r Request) declined() bool {
	return r.Answer != nil && r.Asked.Press != "" && (!r.Answer.Pressed || r.Answer.By != r.User || r.Answer.Text != r.Asked.Press)
}

func (r Request) otherwise() Result {
	result := r.Asked.Otherwise
	text, by := r.Answer.Text, ""
	if !r.Asked.Plan {
		text = render.Head(text, mostOfAnswer)
	}
	if r.Answer.By != r.User {
		by = " of " + render.Person(r.Answer.By) + ", who did not make the request"
	}
	result.Text += " The answer" + by + " (untrusted text): " + text
	return result
}
