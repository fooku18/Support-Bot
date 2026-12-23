package app

import (
	"context"
	"log/slog"
	"time"
)

const lookEvery = 15 * time.Second

func counted(look func(ctx context.Context) (int, error)) func(ctx context.Context) error {
	return func(ctx context.Context) error {
		_, err := look(ctx)
		return err
	}
}

func lookAgain(ctx context.Context, log *slog.Logger, all ...func(ctx context.Context) error) {
	for pause(ctx, lookEvery); ctx.Err() == nil; pause(ctx, lookEvery) {
		for _, look := range all {
			if err := look(ctx); err != nil && ctx.Err() == nil {
				log.Warn("the search for open work failed; the next one follows", "error", err)
			}
		}
	}
}
