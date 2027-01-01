package tool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"time"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/schema"
)

type Spec struct {
	Name               string
	Description        string
	Short              string
	Input              schema.Schema
	Writes             bool
	Approved           bool
	Stepwise           bool
	Changes            bool
	Public             bool
	Always             bool
	InThread           bool
	InThreadOrSchedule bool
	Attended           bool
	InName             bool
	ByPerson           bool
	Longest            time.Duration
	Unsure             string
}

type Request struct {
	access.Subject
	Run          string
	Conversation string
	Call         string
	Input        json.RawMessage
	Asked        Question
	Answer       *Answer
	Left         time.Duration
	Script       bool
	MayAsk       bool
	Steered      bool
	Nested       bool
	InReach      []string
	dispatcher   *Dispatcher
}

func (r Request) Use(ctx context.Context, tools []Tool, call, name string, input json.RawMessage) (Result, error) {
	r.Call, r.Input, r.Asked, r.Answer, r.MayAsk, r.Nested = r.Call+"/"+call, input, Question{}, nil, false, true
	return r.dispatcher.Call(ctx, tools, name, r)
}

func (r Request) Permitted(ctx context.Context) error {
	_, err := r.dispatcher.Guard.DuringRun(ctx, r.Subject)
	return err
}

type Result struct {
	Text    string      `json:"text"`
	Error   bool        `json:"error,omitempty"`
	Images  []llm.Block `json:"images,omitempty"`
	Refused bool        `json:"-"`
	Ask     *Question   `json:"-"`
}

func JSON(v any) (Result, error) {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(v)
	return Result{Text: string(bytes.TrimSpace(b.Bytes()))}, err
}

type Tool struct {
	Spec
	ask function
	run function
}

type function func(ctx context.Context, r Request) (Result, error)

func New[In any](s Spec, run func(ctx context.Context, r Request, in In) (Result, error)) Tool {
	return Tool{Spec: s, run: typed(run)}
}

func typed[In any](f func(ctx context.Context, r Request, in In) (Result, error)) function {
	return func(ctx context.Context, r Request) (Result, error) {
		var in In
		if len(r.Input) > 0 {
			if err := json.Unmarshal(r.Input, &in); err != nil {
				return Result{}, fmt.Errorf("the input does not fit: %w", err)
			}
		}
		return f(ctx, r, in)
	}
}
