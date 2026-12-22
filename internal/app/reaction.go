package app

import (
	"context"
	"log/slog"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/run"
)

type reaction struct {
	guard *access.Guard
	log   *slog.Logger
}

const hourglass = "hourglass_flowing_sand"

func (r reaction) mark(ctx context.Context, one run.Run, on bool) {
	s := access.Subject{Team: one.TeamID, Channel: one.ChannelID, Thread: one.ThreadTS, User: one.UserID, Source: one.SourceTS}
	if err := r.guard.Mark(ctx, s, hourglass, on); err != nil {
		r.log.Warn("reaction not set", "run", one.ID, "error", err)
	}
}

func (r reaction) Working(ctx context.Context, one run.Run) { r.mark(ctx, one, true) }

func (r reaction) Calling(context.Context, run.Run, llm.Block) {}

func (r reaction) Ended(ctx context.Context, one run.Run) { r.mark(ctx, one, false) }
