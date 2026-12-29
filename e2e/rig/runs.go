package rig

import (
	"context"

	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func (r *Rig) Watching() run.Part {
	return run.Part{Offer: func(ctx context.Context, now run.Run, _ settings.Channel) (tool.Offered, error) {
		r.working.Store(now.Subject().Thread, ctx)
		return tool.Offered{}, nil
	}}
}

func (r *Rig) Interrupted(thread string) {
	r.T.Helper()
	Eventually(r.T, "the interruption of the run", func() bool {
		ctx, found := r.working.Load(thread)
		return found && ctx.(context.Context).Err() != nil
	})
}
