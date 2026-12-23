package app

import (
	"context"
	"log/slog"
	"time"

	"lumi/internal/assembly"
)

const lookEvery = 5 * time.Second

func lookAgain(ctx context.Context, all *assembly.Assembly, log *slog.Logger) {
	for pause(ctx, lookEvery); ctx.Err() == nil; pause(ctx, lookEvery) {
		if _, _, err := all.Recover(ctx); err != nil && ctx.Err() == nil {
			log.Warn("the search for open work failed; the next one follows", "error", err)
		}
	}
}
