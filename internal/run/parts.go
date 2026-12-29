package run

import (
	"context"
	"slices"
	"strings"

	"lumi/internal/llm"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type Part struct {
	Offer   func(ctx context.Context, r Run, channel settings.Channel) (tool.Offered, error)
	Working func(ctx context.Context, r Run)
	Calling func(ctx context.Context, r Run, call llm.Block)
	Ended   func(ctx context.Context, r Run)
	Buttons func(ctx context.Context, r Run, whole bool) []any
	Aside   func(ctx context.Context, r Run) string
}

func (e *Engine) offered(ctx context.Context, r Run, channel settings.Channel) (out tool.Offered, err error) {
	for _, p := range e.Parts {
		if p.Offer == nil {
			continue
		}
		more, err := p.Offer(ctx, r, channel)
		if err != nil {
			return tool.Offered{}, err
		}
		out.Tools, out.System, out.Searches = slices.Concat(out.Tools, more.Tools), slices.Concat(out.System, more.System), max(out.Searches, more.Searches)
	}
	out.Tools = slices.DeleteFunc(out.Tools, r.Without)
	return out, nil
}

func (e *Engine) working(ctx context.Context, r Run) {
	for _, p := range e.watching(r) {
		if p.Working != nil {
			p.Working(ctx, r)
		}
	}
}

func (e *Engine) calling(ctx context.Context, r Run, call llm.Block) {
	for _, p := range e.watching(r) {
		if p.Calling != nil {
			p.Calling(ctx, r, call)
		}
	}
}

func (e *Engine) ended(ctx context.Context, r Run) {
	for _, p := range e.watching(r) {
		if p.Ended != nil {
			p.Ended(ctx, r)
		}
	}
}

func (e *Engine) watching(r Run) []Part {
	if r.Unattended() {
		return nil
	}
	return e.Parts
}

func (e *Engine) buttons(ctx context.Context, r Run, whole bool) (below []any) {
	for _, p := range e.Parts {
		if p.Buttons != nil {
			below = append(below, p.Buttons(ctx, r, whole)...)
		}
	}
	return below
}

func (e *Engine) asides(ctx context.Context, r Run) string {
	var all []string
	for _, p := range e.Parts {
		if p.Aside != nil {
			if text := p.Aside(ctx, r); text != "" {
				all = append(all, text)
			}
		}
	}
	return strings.Join(all, "\n\n")
}
