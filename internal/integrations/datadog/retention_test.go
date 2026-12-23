package datadog_test

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemcp"
	"lumi/internal/spec"
)

var indexes = fakemcp.Tool{Name: "list_datadog_log_indexes", Description: "List the log indexes.", InputSchema: object}

const (
	kept    = `[{"name":"audit","num_retention_days":3,"filter_query":"source:x"},{"name":"other","num_retention_days":30},{"name":"info","num_retention_days":3},{"name":"main","num_retention_days":7}]`
	short   = `[{"name":"audit","num_retention_days":3},{"name":"main","num_retention_days":7}]`
	expired = "Datadog no longer keeps logs for this time window. "
)

func logsOf(t *testing.T, list string) (desk, *fakemcp.Server) {
	s, fake := connect(t, nil, logs, indexes, monitors)
	fake.Answer = func(c fakemcp.Call) fakemcp.Answer {
		if c.Tool == indexes.Name {
			return fakemcp.Text(list)
		}
		return fakemcp.Text("0 logs")
	}
	return s, fake
}

func queries(fake *fakemcp.Server) int {
	n := 0
	for _, c := range fake.Calls() {
		if c.Tool != indexes.Name {
			n++
		}
	}
	return n
}

func ago(days int) string {
	return time.Now().Add(-time.Duration(days)*24*time.Hour - time.Hour).UTC().Format("2006-01-02T15:04:05Z")
}

func TestExpiredLogsAreNotSearched(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-10")
	s, fake := logsOf(t, short)
	for _, arguments := range []map[string]any{
		{"from": "now-20d", "to": "now-10d"},
		{"from": ago(20), "to": ago(10)},
		{"from": "now-2w", "to": "now - 1w", "indexes": []string{"audit"}},
	} {
		got := s.ask("datadog_call", call{logs.Name, arguments})
		if !strings.HasPrefix(got.Text, "search_datadog_logs: outside_retention: "+expired) || !got.Error || queries(fake) != 0 {
			t.Errorf("%v: %+v after %d queries", arguments, got, queries(fake))
		}
	}
	at := ago(10)
	got := s.ask("datadog_call", call{logs.Name, map[string]any{"from": ago(20), "to": at}})
	if want := "The window ends " + at + ", 10 days ago, but the log indexes keep logs for at most 7 days: main (7 days); audit (3 days). "; !strings.Contains(got.Text, want) || !strings.Contains(got.Text, "look in sources with longer history instead") {
		t.Errorf("got %s", got.Text)
	}
}

func TestPartlyExpiredLogsAreNoted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-11")
	s, fake := logsOf(t, kept)
	from := ago(5)
	got := s.ask("datadog_call", call{logs.Name, map[string]any{"from": from}})
	want := "[log retention: the window starts " + from + ", 5 days ago. These indexes no longer hold logs from its start: audit, info (3 days). Only other (30 days); main (7 days) still do. Missing or low results for the expired part do not mean that nothing happened.]\n0 logs"
	if got.Text != want || got.Error || queries(fake) != 1 {
		t.Errorf("got %+v", got)
	}
	got = s.ask("datadog_call", call{logs.Name, map[string]any{"from": "now-40d", "to": "now"}})
	if !strings.Contains(got.Text, "main (7 days); audit, info (3 days). No index still does.") || !strings.HasSuffix(got.Text, "]\n0 logs") {
		t.Errorf("got %+v", got)
	}
}

func TestAQueryThatCannotBeJudgedRuns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-12")
	old := map[string]any{"from": "now-20d", "to": "now-10d"}
	with := func(name string, value any) map[string]any {
		out := map[string]any{name: value}
		for k, v := range old {
			if out[k] == nil {
				out[k] = v
			}
		}
		return out
	}
	s, fake := logsOf(t, short)
	for i, arguments := range []map[string]any{
		nil, {"from": "now-2d"}, with("storage_tier", "flex"), with("to", "yesterday"), with("from", "2026-13-45"), with("to", "now-9999999mo"),
	} {
		if got := s.ask("datadog_call", call{logs.Name, arguments}); got.Text != "0 logs" || queries(fake) != i+1 {
			t.Errorf("%v: %+v", arguments, got)
		}
	}
	for name, list := range map[string]string{
		"no list":         "you may not list the indexes",
		"an odd entry":    `[{"name":"audit","num_retention_days":3},{"name":"main"}]`,
		"no index at all": `[]`,
		"an odd time":     `[{"name":"main","num_retention_days":213504}]`,
	} {
		s, _ := logsOf(t, list)
		if got := s.ask("datadog_call", call{logs.Name, old}); got.Text != "0 logs" {
			t.Errorf("%s: %+v", name, got)
		}
	}
	s, fake = connect(t, nil, logs)
	if got := s.ask("datadog_call", call{logs.Name, old}); got.Text != "search_datadog_logs answered" || len(fake.Calls()) != 1 {
		t.Errorf("without a tool that lists indexes: %+v", got)
	}
	s, fake = logsOf(t, short)
	if s.ask("datadog_call", call{monitors.Name, old}); len(fake.Calls()) != 1 {
		t.Errorf("another tool than one for logs asks for the indexes: %+v", fake.Calls())
	}
}
