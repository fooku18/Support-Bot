package usage

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"lumi/internal/db"
	"lumi/internal/llm"
)

type Store struct {
	DB     *db.DB
	Prices *Prices
	Log    *slog.Logger
}

const patience = 5 * time.Second

func (s *Store) Record(ctx context.Context, a llm.Attempt) {
	ctx, cancel := context.WithTimeout(ctx, 2*patience)
	defer cancel()
	var usd *float64
	if a.Usage != (llm.Usage{}) || a.Status >= http.StatusBadRequest {
		usd = s.Prices.USD(ctx, a.Model, a.Usage)
	}
	_, err := s.DB.Exec(ctx, `insert into model_requests (at, purpose, run_id, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort,
			outcome, status, duration_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, usd)
		values ($1, $2, nullif($3, '')::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
		a.At, a.For.Purpose, a.For.Run, a.For.Team, a.For.Channel, a.For.Thread, a.For.User, a.Model.Key, a.Model.Route, a.Model.ID, a.Effort,
		a.Outcome, a.Status, a.Duration.Milliseconds(), a.Usage.Input, a.Usage.Output, a.Usage.CacheRead, a.Usage.CacheWrite, a.Usage.Searches, usd)
	if err != nil {
		s.Log.Error("a model request is missing in the usage records", "purpose", a.For.Purpose, "run", a.For.Run, "model", a.Model.Key, "input", a.Usage.Input, "output", a.Usage.Output, "error", err)
	}
}
