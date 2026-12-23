package run

import (
	"context"
	"errors"

	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/tool"
)

type Tried struct {
	Run
	Messages []llm.Message
	Question *tool.Question
}

func (t Tried) Answered() bool { return t.Outcome == outcomeAnswer }

func (e *Engine) Try(ctx context.Context, conversation string) (Tried, error) {
	r, found, err := e.store.next(ctx, conversation)
	if err != nil || !found {
		return Tried{}, errors.Join(err, errMoved)
	}
	if err := crash.Guard(func() error { return e.work(ctx, r) }); err != nil {
		return Tried{}, err
	}
	out := Tried{}
	if out.Run, err = db.One[Run](ctx, e.DB, "select "+runColumns+" from runs where id = $1", r.ID); err != nil {
		return out, err
	}
	turns, err := e.store.history(ctx, conversation)
	if err != nil {
		return out, err
	}
	out.Messages = (&job{turns: turns}).messages()
	if out.State == stateAsking {
		q, err := e.store.unanswered(ctx, r.ID)
		if err != nil {
			return out, err
		}
		out.Question = &q.Question
	}
	return out, nil
}
