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

	parts = "create temporary table parts on commit drop as select run_id, team_id, channel_id, thread_ts, user_id, min(at) as first, count(*) as requests, " + failed + ", " + tokens + ", " + costs
	added = "sum(usd) as usd, coalesce(sum(measured), 0)::int as measured, coalesce(sum(priced), 0)::int as priced"
	whole = "run_id is not null and measured > 0 and priced = measured"

	totals = `select count(run_id) as runs, count(run_id) filter (where thread_ts <> '') as in_threads,
		count(distinct (team_id, channel_id, thread_ts)) filter (where run_id is not null and thread_ts <> '') as threads,
		count(distinct (team_id, user_id)) filter (where run_id is not null and user_id <> '') as requesters,
		coalesce(sum(requests), 0)::int as requests, coalesce(sum(not_completed), 0)::int as not_completed, coalesce(sum(read), 0)::bigint as read, coalesce(sum(written), 0)::bigint as written, ` + added + " from parts"
	perRun = "select count(*) filter (where " + whole + ") as runs, count(*) filter (where not (" + whole + ")) as left_by, max(usd) filter (where " + whole + ") as most, percentile_cont(0.5) within group (order by usd) filter (where " + whole + `) as median,
		case when count(*) filter (where ` + whole + ") >= 20 then percentile_cont(0.9) within group (order by usd) filter (where " + whole + ") end as p90 from parts where run_id is not null"
	threads = "select team_id, channel_id, thread_ts, min(first) as first, count(run_id) as runs, sum(requests)::int as requests, " + added + ` from parts where thread_ts <> ''
		group by team_id, channel_id, thread_ts having count(run_id) > 0 and sum(usd) > 0 order by round(sum(usd)::numeric, 6) desc, first limit 10`
)

func (f Filter) from() (sql string, args []any) {
	sql, args = " from model_requests m where m.at >= $1 and m.at < $2", []any{f.From, f.end()}
	switch {
	case f.Channel != "":
		return sql + " and m.team_id = $3 and m.channel_id = $4", append(args, f.Team, f.Channel)
	case !f.Tests:
		sql += " and not exists (select 1 from channels c where c.team_id = m.team_id and c.channel_id = m.channel_id and c.test)"
	}
	return sql, args
}

func (s *Store) counted(ctx context.Context, f Filter, read func(tx pgx.Tx, from string, args []any) error) error {
	from, args := f.from()
	return pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, parts+from+" group by run_id, team_id, channel_id, thread_ts, user_id", append([]any{pgx.QueryExecModeSimpleProtocol}, args...)...); err != nil {
			return err
		}
		return read(tx, from, args)
	})
}

func (s *Store) Totals(ctx context.Context, f Filter) (t Totals, err error) {
	err = s.counted(ctx, f, func(tx pgx.Tx, _ string, _ []any) error {
		t, err = db.One[Totals](ctx, tx, totals)
		return err
	})
	return t, err
}

func (s *Store) Report(ctx context.Context, f Filter) (r Report, err error) {
	err = s.counted(ctx, f, func(tx pgx.Tx, from string, args []any) error {
		if r.Totals, err = db.One[Totals](ctx, tx, totals); err != nil {
			return err
		}
		if r.PerRun, err = db.One[CostPerRun](ctx, tx, perRun); err != nil {
			return err
		}
		if r.Threads, err = db.All[Thread](ctx, tx, threads); err != nil {
			return err
		}
		if r.Runs, err = db.All[RunsOfDay](ctx, tx, "select first::date as day, count(*) as runs from parts where run_id is not null group by day order by day"); err != nil {
			return err
		}
		if r.Channels, err = db.All[Channel](ctx, tx, `select x.*, coalesce(d.days, 0) as days, d.last, exists (select 1 from channels c where c.team_id = x.team_id and c.channel_id = x.channel_id and c.test) as test
			from (select team_id, channel_id, count(run_id) as runs, count(distinct thread_ts) filter (where run_id is not null and thread_ts <> '') as threads, count(distinct user_id) filter (where run_id is not null and user_id <> '') as requesters,
				percentile_cont(0.5) within group (order by usd) filter (where `+whole+") as per_run, "+added+` from parts group by team_id, channel_id) x
			left join (select team_id, channel_id, count(*) as days, max(day) as last from (select distinct team_id, channel_id, at::date as day`+from+` and run_id is not null) ran group by team_id, channel_id) d using (team_id, channel_id)
			order by x.runs desc, x.channel_id = '', x.team_id, x.channel_id`, args...); err != nil {
			return err
		}
		if r.Costs, err = db.All[CostOfDay](ctx, tx, "select at::date as day, model, sum(usd) as usd"+from+" group by day, model having sum(usd) > 0 order by day, model", args...); err != nil {
			return err
		}
		if r.Models, err = db.All[Model](ctx, tx, "select x.*, coalesce(d.runs, 0) as runs from (select route, model, count(*) as requests, "+failed+", "+tokens+", "+costs+`,
				percentile_cont(0.5) within group (order by duration_ms) as median_ms, case when count(*) >= 20 then percentile_cont(0.9) within group (order by duration_ms) end as p90_ms`+from+` group by route, model) x
			left join (select route, model, count(*) as runs from (select distinct route, model, run_id`+from+` and run_id is not null) ran group by route, model) d using (route, model)
			order by x.requests desc, x.route, x.model`, args...); err != nil {
			return err
		}
		r.Purposes, err = db.All[Purpose](ctx, tx, "select purpose, count(*) as requests, "+costs+from+" group by purpose order by usd desc nulls last, purpose", args...)
		return err
	})
	return r, err
}
