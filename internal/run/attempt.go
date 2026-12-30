package run

import (
	"cmp"
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"lumi/internal/crash"
)

const mostCrashes = 3

func (e *Engine) attempt(ctx context.Context, r Run) error {
	if r.Crashes >= mostCrashes && (r.State == stateQueued || r.State == stateWorking) {
		e.Log.Error("run given up: it broke off again and again before a step was stored", "run", r.ID, "times", r.Crashes)
		return e.crashed(ctx, r)
	}
	err := crash.Guard(func() error { return e.advance(ctx, r) })
	if crash.Of(err) == nil || ctx.Err() != nil {
		return err
	}
	e.Log.Error("run crashed", "run", r.ID, "error", err)
	now, err := e.reread(ctx, r)
	if err != nil {
		return err
	}
	return e.crashed(ctx, now)
}

func (e *Engine) crashed(ctx context.Context, r Run) error {
	if r.State == stateAnswered && r.Outcome == outcomeFailed {
		r.Outcome = outcomeWithheld
		return e.close(ctx, r)
	}
	if r.State == stateWorking && r.Kind == Alert && r.Crashes <= mostCrashes {
		var recovered bool
		err := e.atWork(ctx, r.ID, func() error {
			return crash.Guard(func() error {
				j := &job{Run: r}
				answer, found, err := e.answerInHand(ctx, j)
				if err != nil || !found {
					return err
				}
				j.Retry = false
				e.Log.Warn("alert run given up during second try; posting the answer in hand", "run", r.ID)
				if err := e.finish(ctx, j, outcomeAnswer, answer); err != nil {
					return err
				}
				recovered = true
				return nil
			})
		})
		switch {
		case err == nil && recovered:
			return nil
		case ctx.Err() != nil || errors.Is(err, errMoved):
			return cmp.Or(err, ctx.Err())
		case crash.Of(err) != nil:
			e.Log.Error("alert recovery crashed", "run", r.ID, "error", err)
		case err != nil:
			return err
		}
	}
	r.Outcome, r.Answer, r.Retry = outcomeFailed, r.goesOn(noticeFailed), r.kind().Retry
	return e.store.locked(ctx, r, func(tx pgx.Tx) error {
		if err := moved(tx.Exec(ctx, "update runs set state = 'answered', outcome = $3, answer = $4, retry = $5 where id = $1 and state = $2", r.ID, r.State, r.Outcome, r.Answer, r.Retry)); err != nil {
			return err
		}
		return nameLate(ctx, tx, r)
	})
}
