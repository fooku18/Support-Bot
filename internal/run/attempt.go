package run

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"lumi/internal/crash"
)

const mostCrashes = 3

func (e *Engine) attempt(ctx context.Context, r Run) error {
	if r.Crashes >= mostCrashes && (r.State == stateQueued || r.State == stateWorking) {
		e.Log.Error("run given up: the process died again and again while it worked on it", "run", r.ID, "times", r.Crashes)
		return e.crashed(ctx, r)
	}
	err := crash.Guard(func() error { return e.advance(ctx, r) })
	if crash.Of(err) == nil || ctx.Err() != nil {
		return err
	}
	e.Log.Error("run crashed", "run", r.ID, "error", err)
	now, found, err := e.store.next(ctx, r.ConversationID)
	if err != nil || !found || now.ID != r.ID {
		return errors.Join(err, errMoved)
	}
	return e.crashed(ctx, now)
}

func (e *Engine) crashed(ctx context.Context, r Run) error {
	if r.kind().Quiet {
		return e.quietly(ctx, r, outcomeFailed, noticeFailed)
	}
	if r.State == stateAnswered && r.Outcome == outcomeFailed {
		r.Outcome = outcomeWithheld
		return e.close(ctx, r)
	}
	r.Outcome, r.Answer, r.Retry = outcomeFailed, noticeFailed, r.kind().Retry
	if r.Retry {
		r.Answer += "\n\n" + retryHint
	}
	return e.store.locked(ctx, r, func(tx pgx.Tx) error {
		return moved(tx.Exec(ctx, "update runs set state = 'answered', outcome = $3, answer = $4, retry = $5 where id = $1 and state = $2", r.ID, r.State, r.Outcome, r.Answer, r.Retry))
	})
}
