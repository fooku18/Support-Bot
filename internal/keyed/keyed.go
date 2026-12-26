package keyed

import (
	"context"
	"sync"
)

type Group struct {
	ctx  context.Context
	work func(ctx context.Context, key string) (more bool)
	mu   sync.Mutex
	busy map[string]bool
	done sync.WaitGroup
	shut bool
}

func New(ctx context.Context, work func(ctx context.Context, key string) (more bool)) *Group {
	return &Group{ctx: ctx, work: work, busy: map[string]bool{}}
}

func (g *Group) Wake(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.shut {
		return
	}
	if _, running := g.busy[key]; running {
		g.busy[key] = true
		return
	}
	g.busy[key] = false
	g.done.Go(func() { g.serve(key) })
}

func (g *Group) serve(key string) {
	for {
		more := g.work(g.ctx, key)
		g.mu.Lock()
		if g.ctx.Err() != nil || (!more && !g.busy[key]) {
			delete(g.busy, key)
			g.mu.Unlock()
			return
		}
		g.busy[key] = false
		g.mu.Unlock()
	}
}

func (g *Group) Wait() {
	g.mu.Lock()
	g.shut = true
	g.mu.Unlock()
	g.done.Wait()
}
