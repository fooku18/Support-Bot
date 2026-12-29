package usage_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"testing"
	"time"

	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
	"lumi/internal/usage"
)

const (
	team    = "T0123456789"
	alerts  = "C0123456789"
	trials  = "C0123456787"
	unsaved = "C0123456788"
)

type request struct {
	at      string
	run     int
	channel string
	thread  string
	user    string
	model   string
	outcome string
	ms      int
	in, out int
	usd     any
	purpose string
}

func at(text string) time.Time {
	t, err := time.Parse("2006-01-02 15:04", "2026-"+text)
	if err != nil {
		panic(err)
	}
	return t
}

func store(t *testing.T, requests ...request) *usage.Store {
	t.Helper()
	d := dbtest.New(t)
	for _, sql := range []string{
		"insert into workspaces (team_id, name, bot_user_id, bot_token) values ('" + team + "', 'Example', 'U0123456789', 'x')",
		"insert into channels (team_id, channel_id, name, test) values ('" + team + "', '" + alerts + "', 'alerts', false), ('" + team + "', '" + trials + "', 'bot-tests', true)",
	} {
		if _, err := d.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	for _, r := range requests {
		var run any
		if r.run > 0 {
			run = fmt.Sprintf("00000000-0000-4000-8000-%012d", r.run)
		}
		route := map[string]string{"one": "anthropic", "two": "vertex-claude"}[r.model]
		if r.purpose == "" {
			r.purpose = "run"
		}
		if _, err := d.Exec(t.Context(), `insert into model_requests (at, purpose, run_id, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, usd)
			values ($1, $2, $3, $4, $5, $6, $7, 'key', $8, $9, '', $10, 200, $11, $12, $13, $12, $12, 0, $14)`,
			at(r.at), r.purpose, run, team, r.channel, r.thread, r.user, route, r.model, r.outcome, r.ms, r.in, r.out, r.usd); err != nil {
			t.Fatal(err)
		}
	}
	return &usage.Store{DB: d, Log: slog.New(slog.DiscardHandler)}
}

var counted = []request{
	{"11-01 23:58", 1, alerts, "1.1", "U0123456781", "one", "completed", 100, 10, 10, 0.5, ""},
	{"11-01 23:59", 1, alerts, "1.1", "U0123456781", "one", "completed", 200, 10, 10, 0.25, ""},
	{"11-02 00:01", 1, alerts, "1.1", "U0123456781", "one", "completed", 300, 10, 10, 0.125, ""},
	{"11-02 10:00", 2, alerts, "1.1", "U0123456782", "two", "completed", 400, 10, 10, 0.25, ""},
	{"11-02 10:01", 2, alerts, "1.1", "U0123456782", "two", "failed", 50, 10, 0, nil, ""},
	{"11-03 12:00", 3, alerts, "2.2", "U0123456781", "one", "interrupted", 1000, 0, 0, nil, ""},
	{"11-02 12:00", 4, trials, "3.3", "U0123456783", "one", "completed", 100, 10, 10, 2, ""},
	{"11-03 12:00", 5, unsaved, "4.4", "B0123456789", "two", "completed", 600, 10, 10, 0.5, ""},
	{"11-03 13:00", 6, unsaved, "", "U0123456781", "two", "completed", 600, 10, 10, 0.25, ""},
	{"11-03 13:01", 0, unsaved, "4.4", "U0123456784", "one", "completed", 10, 10, 1, 0.0625, "decide"},
	{"11-04 00:00", 7, alerts, "1.1", "U0123456781", "one", "completed", 100, 10, 10, 8, ""},
	{"10-31 23:59", 8, alerts, "5.5", "U0123456781", "one", "completed", 100, 10, 10, 16, ""},
	{"11-01 00:00", 8, alerts, "5.5", "U0123456781", "one", "failed", 700, 0, 0, nil, ""},
	{"11-01 00:01", 8, alerts, "5.5", "U0123456781", "one", "completed", 700, 10, 10, 1, ""},
}

func days(from, to string) usage.Range {
	return usage.Range{From: at(from + " 00:00"), To: at(to + " 00:00")}
}

func read(t *testing.T, s *usage.Store, f usage.Filter) usage.Report {
	t.Helper()
	r, err := s.Report(t.Context(), f)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func same(t *testing.T, what string, got, want any) {
	t.Helper()
	g, _ := json.Marshal(got)
	w, _ := json.Marshal(want)
	if string(g) != string(w) {
		t.Errorf("%s:\n got %s\nwant %s", what, g, w)
	}
}

func cost(usd float64, priced, measured int) usage.Cost {
	return usage.Cost{USD: &usd, Priced: priced, Measured: measured}
}

func on(day string) *time.Time { d := at(day + " 00:00"); return &d }

func dollars(usd float64) *float64 { return &usd }

func TestTheFiguresOfARange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-3", "ANA-4", "ANA-5", "ANA-6", "ANA-7", "ANA-8", "ANA-16")
	r := read(t, store(t, counted...), usage.Filter{Range: days("11-01", "11-03")})
	same(t, "the totals", r.Totals, usage.Totals{Runs: 6, InThreads: 5, Threads: 4, Requesters: 3, Requests: 11, NotCompleted: 3, Read: 270, Written: 71, Cost: cost(2.9375, 8, 9)})
	same(t, "the runs of each day", r.Runs, []usage.RunsOfDay{{*on("11-01"), 2}, {*on("11-02"), 1}, {*on("11-03"), 3}})
	same(t, "the cost of each day", r.Costs, []usage.CostOfDay{{*on("11-01"), "one", 1.75}, {*on("11-02"), "one", 0.125}, {*on("11-02"), "two", 0.25}, {*on("11-03"), "one", 0.0625}, {*on("11-03"), "two", 0.75}})
	same(t, "the cost of a run", r.PerRun, usage.CostPerRun{Runs: 4, LeftBy: 2, Median: dollars(0.6875), Most: dollars(1)})
	same(t, "the channels", r.Channels, []usage.Channel{
		{TeamID: team, ChannelID: alerts, Runs: 4, Threads: 3, Requesters: 2, Days: 3, Last: on("11-03"), PerRun: dollars(0.9375), Cost: cost(2.125, 5, 6)},
		{TeamID: team, ChannelID: unsaved, Runs: 2, Threads: 1, Requesters: 2, Days: 1, Last: on("11-03"), PerRun: dollars(0.375), Cost: cost(0.8125, 3, 3)},
	})
	same(t, "the models", r.Models, []usage.Model{
		{Route: "anthropic", Model: "one", Requests: 7, Runs: 3, NotCompleted: 2, Read: 150, Written: 41, MedianMS: 300, Cost: cost(1.9375, 5, 5)},
		{Route: "vertex-claude", Model: "two", Requests: 4, Runs: 3, NotCompleted: 1, Read: 120, Written: 30, MedianMS: 500, Cost: cost(1, 3, 4)},
	})
	same(t, "the purposes", r.Purposes, []usage.Purpose{{"run", 10, cost(2.875, 7, 8)}, {"decide", 1, cost(0.0625, 1, 1)}})
	for i := range r.Threads {
		r.Threads[i].First = r.Threads[i].First.UTC()
	}
	same(t, "the threads", r.Threads, []usage.Thread{
		{team, alerts, "1.1", at("11-01 23:58"), 2, 5, cost(1.125, 4, 5)},
		{team, alerts, "5.5", at("11-01 00:00"), 1, 2, cost(1, 1, 1)},
		{team, unsaved, "4.4", at("11-03 12:00"), 1, 2, cost(0.5625, 2, 2)},
	})
}

func TestWhichChannelsCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-2")
	s := store(t, counted...)
	november := days("11-01", "11-03")
	if r := read(t, s, usage.Filter{Range: november, Tests: true}); r.Totals.Runs != 7 || *r.Totals.USD != 4.9375 || r.Threads[0].ChannelID != trials || !r.Channels[2].Test {
		t.Errorf("with test channels: %+v %+v", r.Totals, r.Channels)
	}
	if r := read(t, s, usage.Filter{Range: november, Team: team, Channel: trials}); r.Totals.Runs != 1 || len(r.Channels) != 1 || len(r.Models) != 1 || r.Models[0].Runs != 1 || len(r.Costs) != 1 || len(r.Runs) != 1 || r.PerRun.Runs != 1 {
		t.Errorf("a test channel that is chosen: %+v", r)
	}
	if r := read(t, s, usage.Filter{Range: november, Team: team, Channel: unsaved}); r.Totals.Runs != 2 || *r.Totals.USD != 0.8125 || len(r.Threads) != 1 || len(r.Purposes) != 2 {
		t.Errorf("one channel: %+v", r)
	}
	if r := read(t, s, usage.Filter{Range: november, Team: "T0000000000", Channel: alerts}); r.Totals.Requests != 0 {
		t.Errorf("a channel of another workspace: %+v", r.Totals)
	}
}

func TestADayAndAnEmptyLedger(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-1", "ANA-3", "ANA-5")
	s := store(t, counted...)
	if r := read(t, s, usage.Filter{Range: days("11-02", "11-02")}); r.Totals.Runs != 2 || r.Totals.Threads != 1 || r.Totals.Requests != 3 || len(r.Runs) != 1 || r.Runs[0].Runs != 2 {
		t.Errorf("one day: %+v", r)
	}
	overnight := read(t, store(t, counted[:3]...), usage.Filter{Range: days("11-01", "11-03")})
	same(t, "the runs of a night", overnight.Runs, []usage.RunsOfDay{{*on("11-01"), 1}})
	if c := overnight.Channels[0]; c.Days != 1 || !c.Last.Equal(*on("11-01")) {
		t.Errorf("a run over midnight counts on %d days, the last is %v", c.Days, c.Last)
	}
	r := read(t, s, usage.Filter{Range: days("10-01", "10-02")})
	if r.Totals != (usage.Totals{}) || r.PerRun != (usage.CostPerRun{}) || len(r.Runs)+len(r.Costs)+len(r.Channels)+len(r.Models)+len(r.Threads)+len(r.Purposes) != 0 {
		t.Errorf("before the first request: %+v", r)
	}
	only := store(t, request{"11-01 00:00", 1, alerts, "1.1", "U0123456781", "one", "completed", 1, 10, 10, nil, ""})
	if r := read(t, only, usage.Filter{Range: days("11-01", "11-01")}); r.Totals.USD != nil || r.Totals.Measured != 1 || r.PerRun.Median != nil || r.PerRun.LeftBy != 1 || len(r.Costs) != 0 || len(r.Threads) != 0 {
		t.Errorf("without a price: %+v", r)
	}
}

func TestNinetyPercent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-16")
	var many []request
	for i := 1; i <= 20; i++ {
		many = append(many, request{"11-01 00:00", i, alerts, "1.1", "U0123456781", "one", "completed", i, 1, 1, float64(i), ""})
	}
	filter := usage.Filter{Range: days("11-01", "11-01")}
	r := read(t, store(t, many...), filter)
	if r.PerRun.P90 == nil || *r.PerRun.P90 != 18.1 || *r.PerRun.Median != 10.5 || *r.PerRun.Most != 20 || r.Models[0].P90MS == nil || *r.Models[0].P90MS != 18.1 {
		t.Errorf("of 20: %+v %+v", r.PerRun, r.Models)
	}
	if r = read(t, store(t, many[:19]...), filter); r.PerRun.P90 != nil || r.Models[0].P90MS != nil || *r.PerRun.Median != 10 {
		t.Errorf("of 19: %+v %+v", r.PerRun, r.Models)
	}
}

func TestTheLedgerByGroup(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-13")
	s := store(t, counted...)
	for name, want := range map[string][]string{
		"day": {"2026-11-03 4", "2026-11-02 4", "2026-11-01 4"}, "channel": {"#alerts 8", team + "/" + unsaved + " 3", "#bot-tests 1"},
		"purpose": {"run 11", "decide 1"}, "model": {"anthropic/one 8", "vertex-claude/two 4"}, "route": {"anthropic 8", "vertex-claude 4"},
	} {
		g, _ := usage.FindGroup(name)
		total, rows, err := s.Ledger(t.Context(), days("11-01", "11-03"), g)
		if err != nil {
			t.Fatal(err)
		}
		same(t, "the total by "+name, total, usage.Sums{Requests: 12, Completed: 9, Failed: 2, Interrupted: 1, Read: 300, Written: 81, Cost: cost(4.9375, 9, 10)})
		var got []string
		for _, r := range rows {
			got = append(got, fmt.Sprintf("%s %d", r.Label(), r.Requests))
			if len(r.Key) != len(g.Keys) {
				t.Errorf("the key %v of a %s", r.Key, name)
			}
		}
		same(t, "by "+name, got, want)
	}
	if _, known := usage.FindGroup("mode"); known {
		t.Error("an unknown group is found")
	}
}

func TestOldRequestsLeaveTheLedger(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-15")
	s := store(t, counted[:2]...)
	if _, err := s.DB.Exec(t.Context(), "update model_requests set at = date_trunc('day', now()) - interval '400 days' - interval '1 second' where duration_ms = 100"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(t.Context(), "update model_requests set at = date_trunc('day', now()) - interval '400 days' where duration_ms = 200"); err != nil {
		t.Fatal(err)
	}
	if err := s.Prune(t.Context()); err != nil {
		t.Fatal(err)
	}
	kept, err := s.Kept(t.Context())
	if err != nil || kept.Requests != 1 {
		t.Errorf("kept %+v, %v", kept, err)
	}
}
