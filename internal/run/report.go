package run

import (
	"context"

	"lumi/internal/db"
)

const everywhere = "00000000-0000-0000-0000-000000000000"

type ending struct {
	ID          string   `db:"id"`
	Team        string   `db:"team_id"`
	Channel     string   `db:"channel_id"`
	Thread      string   `db:"thread_ts"`
	User        string   `db:"user_id"`
	Kind        string   `db:"kind"`
	Trigger     string   `db:"origin"`
	Outcome     string   `db:"outcome"`
	Model       string   `db:"model"`
	Effort      string   `db:"effort"`
	Steps       int      `db:"steps"`
	Tools       int      `db:"tools"`
	ToolsFailed int      `db:"tools_failed"`
	Input       int64    `db:"input"`
	Output      int64    `db:"output"`
	CacheRead   int64    `db:"cache_read"`
	CacheWrite  int64    `db:"cache_write"`
	USD         *float64 `db:"usd"`
	Worked      float64  `db:"worked"`
	Took        float64  `db:"took"`
}

func (s store) ended(ctx context.Context, conversation string) ([]ending, error) {
	return db.All[ending](ctx, s.db, `with ended as (update runs set reported = true where state = 'done' and not reported and ($1 = $2 or conversation_id = $1::uuid) returning *)
		select id, team_id, channel_id, thread_ts, user_id, kind, origin, outcome, model, effort, steps, tools, tools_failed, input, output, cache_read, cache_write, usd,
			round(worked_ms / 1000.0, 1)::float8 as worked, round(extract(epoch from coalesce(ended_at, now()) - created_at), 1)::float8 as took
		from ended e
		cross join lateral (select count(*) as tools, count(*) filter (where (result->>'error')::boolean) as tools_failed from tool_results where run_id = e.id) t
		cross join lateral (select coalesce(sum(input_tokens), 0)::bigint as input, coalesce(sum(output_tokens), 0)::bigint as output,
			coalesce(sum(cache_read_tokens), 0)::bigint as cache_read, coalesce(sum(cache_write_tokens), 0)::bigint as cache_write, sum(usd) as usd
			from model_requests where run_id = e.id) m
		order by created_at, id`, conversation, everywhere)
}

func (e *Engine) report(ctx context.Context, conversation string) {
	all, err := e.store.ended(ctx, conversation)
	if err != nil && ctx.Err() == nil {
		e.Log.Warn("the end of a request is not in the log yet", "conversation", conversation, "error", err)
	}
	for _, r := range all {
		e.Log.Info("request finished", "run", r.ID, "team", r.Team, "channel", r.Channel, "thread", r.Thread, "user", r.User, "kind", r.Kind, "trigger", r.Trigger, "outcome", r.Outcome,
			"model", r.Model, "effort", r.Effort, "steps", r.Steps, "tools", r.Tools, "tools_failed", r.ToolsFailed,
			"input", r.Input, "output", r.Output, "cache_read", r.CacheRead, "cache_write", r.CacheWrite, "usd", r.USD, "worked_s", r.Worked, "took_s", r.Took)
	}
}
