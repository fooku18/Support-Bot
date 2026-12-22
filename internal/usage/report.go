package usage

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

type Range struct {
	From, To time.Time
}

func (r Range) end() time.Time { return r.To.AddDate(0, 0, 1) }

type Filter struct {
	Range
	Team, Channel string
	Tests         bool
}

type Cost struct {
	USD      *float64 `db:"usd"`
	Measured int      `db:"measured"`
	Priced   int      `db:"priced"`
}

type Report struct {
	Totals   Totals
	Runs     []RunsOfDay
	Costs    []CostOfDay
	PerRun   CostPerRun
	Channels []Channel
	Models   []Model
	Purposes []Purpose
	Threads  []Thread
}

type Totals struct {
	Runs         int   `db:"runs"`
	InThreads    int   `db:"in_threads"`
	Threads      int   `db:"threads"`
	Requesters   int   `db:"requesters"`
	Requests     int   `db:"requests"`
	NotCompleted int   `db:"not_completed"`
	Read         int64 `db:"read"`
	Written      int64 `db:"written"`
	Cost
}

type RunsOfDay struct {
	Day  time.Time `db:"day"`
	Runs int       `db:"runs"`
}

type CostOfDay struct {
	Day   time.Time `db:"day"`
	Model string    `db:"model"`
	USD   float64   `db:"usd"`
}

type CostPerRun struct {
	Runs   int      `db:"runs"`
	LeftBy int      `db:"left_by"`
	Median *float64 `db:"median"`
	P90    *float64 `db:"p90"`
	Most   *float64 `db:"most"`
}

type Channel struct {
	TeamID     string     `db:"team_id"`
	ChannelID  string     `db:"channel_id"`
	Name       string     `db:"name"`
	Test       bool       `db:"test"`
	Runs       int        `db:"runs"`
	Threads    int        `db:"threads"`
	Requesters int        `db:"requesters"`
	Days       int        `db:"days"`
	Last       *time.Time `db:"last"`
	PerRun     *float64   `db:"per_run"`
	Cost
}

type Model struct {
	Route        string   `db:"route"`
	Model        string   `db:"model"`
	Requests     int      `db:"requests"`
	Runs         int      `db:"runs"`
	NotCompleted int      `db:"not_completed"`
	Read         int64    `db:"read"`
	Written      int64    `db:"written"`
	MedianMS     float64  `db:"median_ms"`
	P90MS        *float64 `db:"p90_ms"`
	Cost
}

type Purpose struct {
	Purpose  string `db:"purpose"`
	Requests int    `db:"requests"`
	Cost
}

type Thread struct {
	TeamID    string    `db:"team_id"`
	ChannelID string    `db:"channel_id"`
	Name      string    `db:"name"`
	ThreadTS  string    `db:"thread_ts"`
	First     time.Time `db:"first"`
	Runs      int       `db:"runs"`
	Requests  int       `db:"requests"`
	Cost
}

const (
	costs  = "sum(usd) as usd, count(*) filter (where measured) as measured, count(usd) filter (where measured) as priced"
	tokens = "coalesce(sum(input_tokens + cache_read_tokens + cache_write_tokens), 0)::bigint as read, coalesce(sum(output_tokens), 0)::bigint as written"
	failed = "count(*) filter (where outcome <> 'completed') as not_completed"
	runs   = "count(distinct run_id) as runs"
	people = "count(distinct (team_id, user_id)) filter (where run_id is not null and user_id <> '') as requesters"
	places = "count(distinct (team_id, channel_id, thread_ts)) filter (where run_id is not null and thread_ts <> '') as threads"
	name   = "coalesce((select c.name from channels c where c.team_id = x.team_id and c.channel_id = x.channel_id), '') as name"

	chosen = `with chosen as (select m.*, m.at::date as day from model_requests m where m.at >= $1 and m.at < $2 and case when $4 <> '' then m.team_id = $3 and m.channel_id = $4
			else $5 or not exists (select 1 from channels c where c.team_id = m.team_id and c.channel_id = m.channel_id and c.test) end),
		run as (select run_id, team_id, channel_id, min(day) as day, sum(usd) as usd, coalesce(bool_and(usd is not null) filter (where measured), false) as priced
			from chosen where run_id is not null group by run_id, team_id, channel_id) `
)

func (s *Store) Report(ctx context.Context, f Filter) (r Report, err error) {
	args := []any{f.From, f.end(), f.Team, f.Channel, f.Tests}
	err = pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if r.Totals, err = db.One[Totals](ctx, tx, chosen+"select "+runs+", count(distinct run_id) filter (where thread_ts <> '') as in_threads, "+places+", "+people+", count(*) as requests, "+failed+", "+tokens+", "+costs+" from chosen", args...); err != nil {
			return err
		}
		if r.Runs, err = db.All[RunsOfDay](ctx, tx, chosen+"select day, count(*) as runs from run group by day order by day", args...); err != nil {
			return err
		}
		if r.Costs, err = db.All[CostOfDay](ctx, tx, chosen+"select day, model, sum(usd) as usd from chosen group by day, model having sum(usd) > 0 order by day, model", args...); err != nil {
			return err
		}
		if r.PerRun, err = db.One[CostPerRun](ctx, tx, chosen+`select count(*) filter (where priced) as runs, count(*) filter (where not priced) as left_by, max(usd) filter (where priced) as most,
			percentile_cont(0.5) within group (order by usd) filter (where priced) as median, case when count(*) filter (where priced) >= 20 then percentile_cont(0.9) within group (order by usd) filter (where priced) end as p90 from run`, args...); err != nil {
			return err
		}
		if r.Channels, err = db.All[Channel](ctx, tx, chosen+"select x.*, "+name+`, exists (select 1 from channels c where c.team_id = x.team_id and c.channel_id = x.channel_id and c.test) as test,
			(select percentile_cont(0.5) within group (order by usd) from run where run.team_id = x.team_id and run.channel_id = x.channel_id and priced) as per_run
			from (select team_id, channel_id, `+runs+", "+places+", "+people+", count(distinct day) filter (where run_id is not null) as days, max(day) filter (where run_id is not null) as last, "+costs+" from chosen group by team_id, channel_id) x order by x.runs desc, x.channel_id = '', x.team_id, x.channel_id", args...); err != nil {
			return err
		}
		if r.Models, err = db.All[Model](ctx, tx, chosen+"select route, model, count(*) as requests, "+runs+", "+failed+", "+tokens+", "+costs+`, percentile_cont(0.5) within group (order by duration_ms) as median_ms,
			case when count(*) >= 20 then percentile_cont(0.9) within group (order by duration_ms) end as p90_ms from chosen group by route, model order by requests desc, route, model`, args...); err != nil {
			return err
		}
		if r.Purposes, err = db.All[Purpose](ctx, tx, chosen+"select purpose, count(*) as requests, "+costs+" from chosen group by purpose order by usd desc nulls last, purpose", args...); err != nil {
			return err
		}
		r.Threads, err = db.All[Thread](ctx, tx, chosen+"select x.*, "+name+" from (select team_id, channel_id, thread_ts, min(at) as first, "+runs+", count(*) as requests, "+costs+` from chosen where thread_ts <> ''
			group by team_id, channel_id, thread_ts having count(run_id) > 0 and sum(usd) > 0 order by sum(usd) desc, min(at) limit 10) x order by x.usd desc, x.first`, args...)
		return err
	})
	return r, err
}
