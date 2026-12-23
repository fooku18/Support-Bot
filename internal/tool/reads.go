package tool

import (
	"context"
	"encoding/json"
	"slices"
	"sync"

	"lumi/internal/settings"
)

type Reads struct {
	Tools  []Tool
	now    func(ctx context.Context) ([]Tool, error)
	asking *sync.Mutex
}

func (b *Toolbox) reads(now assigned, team, channel, run string, without Without, by settings.Connection) Reads {
	return Reads{Tools: inScripts(now.tools), asking: &sync.Mutex{}, now: func(ctx context.Context) ([]Tool, error) {
		now, err := b.assigned(ctx, team, channel, run, without)
		if err != nil || !slices.ContainsFunc(now.combining, func(c settings.Connection) bool { return c.ID == by.ID }) {
			return nil, err
		}
		return inScripts(now.tools), nil
	}}
}

func inScripts(tools []Tool) []Tool {
	return slices.DeleteFunc(slices.Clone(tools), func(t Tool) bool { return t.Writes || t.Public })
}

func (s Reads) Call(ctx context.Context, by Request, call, name string, input json.RawMessage) (Result, error) {
	if err := s.permitted(ctx, by); err != nil {
		return Result{}, err
	}
	tools, err := s.now(ctx)
	if err != nil {
		return Result{}, err
	}
	by.Call, by.Input, by.Answer, by.Script, by.MayAsk = by.Call+"/"+call, input, nil, true, false
	return by.dispatcher.Call(ctx, tools, name, by)
}

func (s Reads) permitted(ctx context.Context, by Request) error {
	s.asking.Lock()
	defer s.asking.Unlock()
	_, err := by.dispatcher.Guard.DuringRun(ctx, by.Subject)
	return err
}
