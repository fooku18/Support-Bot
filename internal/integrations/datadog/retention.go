package datadog

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/mcp"
)

const (
	listIndexes    = "list_datadog_log_indexes"
	day            = 24 * time.Hour
	readAgain      = time.Hour
	readAfterError = 10 * time.Minute
	longestLook    = 15 * time.Second
	mostNamed      = 12
	mostDays       = 10_000
)

var (
	relative  = regexp.MustCompile(`^now\s*([-+])\s*(\d{1,7})\s*(mo|s|m|h|d|w)$`)
	epoch     = regexp.MustCompile(`^\d{9,13}$`)
	units     = map[string]time.Duration{"s": time.Second, "m": time.Minute, "h": time.Hour, "d": day, "w": 7 * day, "mo": 30 * day}
	layouts   = []string{time.DateOnly, "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02T15:04:05Z07:00", "2006-01-02T15:04Z07:00", "2006-01-02T15:04:05Z0700"}
	telemetry = json.RawMessage(`{"telemetry":{"intent":"Read log index retention before a log query"}}`)
)

type index struct {
	Name string `json:"name"`
	Days int    `json:"num_retention_days"`
}

func (s *service) indexes(ctx context.Context, reads []mcp.Tool) []index {
	if _, ok := find(reads, listIndexes); !ok {
		return nil
	}
	s.mu.Lock()
	logs, at := s.logs, s.logsAt
	s.mu.Unlock()
	fresh := readAgain
	if logs == nil {
		fresh = readAfterError
	}
	if !at.IsZero() && time.Since(at) < fresh {
		return logs
	}
	limited, cancel := context.WithTimeout(ctx, longestLook)
	defer cancel()
	result, err := s.mcp.Call(limited, listIndexes, telemetry)
	if ctx.Err() != nil {
		return nil
	}
	logs = nil
	if err == nil && !result.Error {
		logs = readIndexes(result.Text)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logs, s.logsAt = logs, time.Now()
	return logs
}

func readIndexes(text string) []index {
	var all []index
	if json.Unmarshal([]byte(text), &all) != nil {
		return nil
	}
	if slices.ContainsFunc(all, func(i index) bool { return i.Name == "" || i.Days < 1 || i.Days > mostDays }) {
		return nil
	}
	return all
}

func moment(given any, otherwise string, now time.Time) (time.Time, bool) {
	if given == nil {
		given = otherwise
	}
	text, _ := given.(string)
	text = strings.TrimSpace(text)
	if text == "now" {
		return now, true
	}
	if m := relative.FindStringSubmatch(text); m != nil {
		n, _ := strconv.Atoi(m[1] + m[2])
		shift := time.Duration(n) * units[m[3]]
		return now.Add(shift), shift/units[m[3]] == time.Duration(n)
	}
	if epoch.MatchString(text) {
		n, _ := strconv.ParseInt(text, 10, 64)
		if n < 1e12 {
			n *= 1000
		}
		return time.UnixMilli(n), true
	}
	for _, layout := range layouts {
		if at, err := time.Parse(layout, text); err == nil {
			return at, true
		}
	}
	return time.Time{}, false
}

func outside(arguments json.RawMessage, indexes []index, now time.Time) (gone, partly string) {
	var asked struct {
		From        any `json:"from"`
		To          any `json:"to"`
		StorageTier any `json:"storage_tier"`
		Indexes     any `json:"indexes"`
	}
	if len(arguments) > 0 && json.Unmarshal(arguments, &asked) != nil || asked.StorageTier != nil && asked.StorageTier != "indexes" {
		return "", ""
	}
	from, known := moment(asked.From, "now-1h", now)
	to, also := moment(asked.To, "now", now)
	if indexes = named(indexes, asked.Indexes); !known || !also || len(indexes) == 0 {
		return "", ""
	}
	ended := func(at time.Time) func(index) bool {
		return func(i index) bool { return at.Before(now.Add(-time.Duration(i.Days) * day)) }
	}
	if !slices.ContainsFunc(indexes, func(i index) bool { return !ended(to)(i) }) {
		longest := slices.MaxFunc(indexes, func(a, b index) int { return cmp.Compare(a.Days, b.Days) })
		return fmt.Sprintf("Datadog no longer keeps logs for this time window. The window ends %s, %s ago, but the log indexes keep logs for at most %d days: %s. Datadog would answer with an empty result, which would not mean that nothing happened: the evidence has expired. Older logs exist only in Datadog log archives, which this tool cannot read. Say that the logs for this time have expired, and look in sources with longer history instead, such as Datadog metrics, deployments, merge requests, tickets or chat history.",
			stamp(to), age(now.Sub(to)), longest.Days, byDays(indexes)), ""
	}
	expired := slices.DeleteFunc(slices.Clone(indexes), func(i index) bool { return !ended(from)(i) })
	if len(expired) == 0 {
		return "", ""
	}
	still := "No index still does."
	if covering := slices.DeleteFunc(slices.Clone(indexes), ended(from)); len(covering) > 0 {
		still = "Only " + byDays(covering) + " still do."
	}
	return "", fmt.Sprintf("[log retention: the window starts %s, %s ago. These indexes no longer hold logs from its start: %s. %s Missing or low results for the expired part do not mean that nothing happened.]\n",
		stamp(from), age(now.Sub(from)), byDays(expired), still)
}

func named(indexes []index, asked any) []index {
	list, _ := asked.([]any)
	if len(list) == 0 {
		return indexes
	}
	some := slices.DeleteFunc(slices.Clone(indexes), func(i index) bool { return !slices.Contains(list, any(i.Name)) })
	if len(some) != len(list) {
		return indexes
	}
	return some
}

func stamp(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05Z") }

func age(d time.Duration) string { return fmt.Sprintf("%d days", int(d/day)) }

func byDays(indexes []index) string {
	names := map[int][]string{}
	var days []int
	for _, i := range indexes {
		if names[i.Days] == nil {
			days = append(days, i.Days)
		}
		names[i.Days] = append(names[i.Days], i.Name)
	}
	slices.SortFunc(days, func(a, b int) int { return b - a })
	var out []string
	for _, d := range days {
		more := ""
		if n := len(names[d]) - mostNamed; n > 0 {
			more = fmt.Sprintf(" and %d more", n)
		}
		out = append(out, fmt.Sprintf("%s%s (%d days)", strings.Join(names[d][:min(len(names[d]), mostNamed)], ", "), more, d))
	}
	return strings.Join(out, "; ")
}
