package tool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"runtime/debug"
	"time"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/schema"
)

type Spec struct {
	Name        string
	Description string
	Short       string
	Input       schema.Schema
	Writes      bool
	Changes     bool
	Public      bool
	Always      bool
	Longest     time.Duration
	Unsure      string
}

type Request struct {
	access.Subject
	Run          string
	Conversation string
	Call         string
	Input        json.RawMessage
	Answer       *Answer
	Frozen       json.RawMessage
	Left         time.Duration
	Script       bool
	Nested       bool
	InReach      []string
	dispatcher   *Dispatcher
}

func (r Request) Use(ctx context.Context, tools []Tool, call, name string, input json.RawMessage) (Result, error) {
	r.Call, r.Input, r.Answer, r.Frozen, r.Nested = r.Call+"/"+call, input, nil, nil, true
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

type crash struct {
	cause any
	stack []byte
}

func (c *crash) Error() string {
	return "the tool crashed; this is a bug of the bot, so the same call will fail again"
}

func safely[T any](do func() (T, error)) (result T, err error) {
	defer func() {
		if cause := recover(); cause != nil {
			err = &crash{cause, debug.Stack()}
		}
	}()
	return do()
}
