package cron_test

import (
	"strings"
	"testing"
	"time"

	"lumi/internal/cron"
	"lumi/internal/spec"
)

func at(t *testing.T, text string) time.Time {
	t.Helper()
	out, err := time.Parse(time.RFC3339, text)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func next(t *testing.T, pattern, zone, after string, count int) string {
	t.Helper()
	s, err := cron.Parse(pattern, zone)
	if err != nil {
		t.Fatalf("%s in %s: %v", pattern, zone, err)
	}
	var out []string
	from := at(t, after)
	for range count {
		run, ok := s.Next(from)
		if !ok {
			out = append(out, "never")
			break
		}
		out = append(out, run.UTC().Format("2006-01-02T15:04Z"))
		from = run
	}
	return strings.Join(out, " ")
}

func TestPatterns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-1", "FUP-17", "SCH-4")
	const saturday = "2026-12-12T10:00:00Z"
	for _, c := range []struct{ pattern, want string }{
		{"* * * * *", "2026-12-12T10:01Z 2026-12-12T10:02Z"},
		{"*/20 10 * * *", "2026-12-12T10:20Z 2026-12-12T10:40Z 2026-12-13T10:00Z"},
		{"50/5 10 * * *", "2026-12-12T10:50Z 2026-12-12T10:55Z 2026-12-13T10:50Z"},
		{"0 9 * * 1-5", "2026-12-14T09:00Z 2026-12-15T09:00Z"},
		{" 0 9-17/2 * NOV-DEC MON,FRI ", "2026-12-14T09:00Z 2026-12-14T11:00Z"},
		{"0 9 * * 7", "2026-12-13T09:00Z 2026-12-20T09:00Z"},
		{"0 9 * * sun", "2026-12-13T09:00Z"},
		{"0 9 1 1 *", "2027-01-01T09:00Z 2028-01-01T09:00Z"},
		{"0 9 29 2 *", "2028-02-29T09:00Z 2032-02-29T09:00Z"},
		{"0 9 15 * 1", "2026-12-14T09:00Z 2026-12-15T09:00Z 2026-12-21T09:00Z"},
		{"0 9 * * MON#1", "2027-01-04T09:00Z 2027-02-01T09:00Z"},
		{"0 9 * * FRI#L", "2026-12-25T09:00Z 2027-01-29T09:00Z"},
		{"0 9 L * *", "2026-12-31T09:00Z 2027-01-31T09:00Z 2027-02-28T09:00Z"},
		{"0 9 31 2 *", "never"},
		{"0 9 * * SAT-SUN", "2026-12-13T09:00Z 2026-12-19T09:00Z 2026-12-20T09:00Z"},
		{"0 9 * * fri-sun", "2026-12-13T09:00Z 2026-12-18T09:00Z 2026-12-19T09:00Z 2026-12-20T09:00Z"},
		{"0 9 * * MON-SUN", "2026-12-13T09:00Z 2026-12-14T09:00Z 2026-12-15T09:00Z"},
		{"0 9 * * MON-SUN/3", "2026-12-13T09:00Z 2026-12-14T09:00Z 2026-12-17T09:00Z"},
		{"0 9 * * SAT-SUN#1", "2027-01-02T09:00Z 2027-01-03T09:00Z 2027-02-06T09:00Z"},
		{"0 9 * * 6-SUN,WED", "2026-12-13T09:00Z 2026-12-16T09:00Z 2026-12-19T09:00Z"},
		{"0 9 * * SUN-SUN", "2026-12-13T09:00Z 2026-12-20T09:00Z"},
		{"0 9 * * SUN-TUE", "2026-12-13T09:00Z 2026-12-14T09:00Z 2026-12-15T09:00Z 2026-12-20T09:00Z"},
	} {
		if got := next(t, c.pattern, "UTC", saturday, strings.Count(c.want, " ")+1); got != c.want {
			t.Errorf("%q gives %s, want %s", c.pattern, got, c.want)
		}
	}
}

func TestTheClockOfTheZone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-15", "SCH-4")
	for _, c := range []struct{ name, pattern, zone, after, want string }{
		{"summer time begins", "0 9 * * *", "Europe/Berlin", "2026-03-27T09:00:00Z", "2026-03-28T08:00Z 2026-03-29T07:00Z"},
		{"summer time ends", "0 9 * * *", "Europe/Berlin", "2026-10-24T09:00:00Z", "2026-10-25T08:00Z"},
		{"a time that is skipped", "30 2 * * *", "Europe/Berlin", "2026-03-28T03:00:00Z", "2026-03-29T01:30Z 2026-03-30T00:30Z"},
		{"a time that is repeated", "30 2 * * *", "Europe/Berlin", "2026-10-24T02:00:00Z", "2026-10-25T00:30Z 2026-10-26T01:30Z"},
		{"every hour, one is repeated", "30 * * * *", "Europe/Berlin", "2026-10-24T23:45:00Z", "2026-10-25T00:30Z 2026-10-25T01:30Z 2026-10-25T02:30Z"},
		{"in the repeated hour", "30 * * * *", "Europe/Berlin", "2026-10-25T01:05:00Z", "2026-10-25T01:30Z"},
		{"every hour, one is skipped", "30 * * * *", "Europe/Berlin", "2026-03-29T00:00:00Z", "2026-03-29T00:30Z 2026-03-29T01:30Z 2026-03-29T02:30Z"},
		{"half an hour", "45 1 * * *", "Australia/Lord_Howe", "2026-04-03T16:00:00Z", "2026-04-04T14:45Z 2026-04-05T15:15Z"},
		{"a day that begins at one", "15 0 * * *", "Africa/Cairo", "2026-04-22T23:00:00Z", "2026-04-23T22:15Z 2026-04-24T21:15Z"},
		{"west of Greenwich", "0 22 * * 0", "America/New_York", "2026-12-12T10:00:00Z", "2026-12-14T03:00Z"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := next(t, c.pattern, c.zone, c.after, strings.Count(c.want, " ")+1); got != c.want {
				t.Errorf("gives %s, want %s", got, c.want)
			}
		})
	}
}

func TestWhatIsNoPattern(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-12", "FUP-18", "SCH-14")
	wrong := func(name, text string) error { return cron.WrongField{Name: name, Text: text} }
	for _, c := range []struct {
		pattern, zone string
		want          error
	}{
		{"0 9 * *", "UTC", cron.ErrFields},
		{"0 0 9 * * *", "UTC", cron.ErrFields},
		{"2027-01-01T09:00:00", "UTC", cron.ErrFields},
		{"60 9 * * *", "UTC", wrong("minute", "60")},
		{"0 24 * * *", "UTC", wrong("hour", "24")},
		{"0 9 0 * *", "UTC", wrong("day", "0")},
		{"0 9 32 * *", "UTC", wrong("day", "32")},
		{"0 9 * 13 *", "UTC", wrong("month", "13")},
		{"0 9 * * 8", "UTC", wrong("weekday", "8")},
		{"0 9 * * MON#6", "UTC", wrong("weekday", "MON#6")},
		{"0 9 * * MONDAY", "UTC", wrong("weekday", "MONDAY")},
		{"0 9 * * #1", "UTC", wrong("weekday", "#1")},
		{"0 17-9 * * *", "UTC", wrong("hour", "17-9")},
		{"*/0 9 * * *", "UTC", wrong("minute", "*/0")},
		{"*/-5 9 * * *", "UTC", wrong("minute", "*/-5")},
		{"+5 9 * * *", "UTC", wrong("minute", "+5")},
		{"1, 9 * * *", "UTC", wrong("minute", "1,")},
		{", 9 * * *", "UTC", wrong("minute", ",")},
		{"0 9 * * FRI-MON", "UTC", wrong("weekday", "FRI-MON")},
		{"0 9 * * 6-0", "UTC", wrong("weekday", "6-0")},
		{"0 9 * JAN-SUN *", "UTC", wrong("month", "JAN-SUN")},
		{"0 25 * 13 MONDAY", "UTC", wrong("hour", "25")},
		{"0 9 ? * 1", "UTC", cron.ErrQuestionMark},
		{"0 9 * * *", "", cron.ErrZone},
		{"0 9 * * *", "Local", cron.ErrZone},
		{"0 9 * * *", "Mars/Olympus", cron.ErrZone},
		{"0 9 * * *", "../etc/passwd", cron.ErrZone},
	} {
		if _, err := cron.Parse(c.pattern, c.zone); err != c.want {
			t.Errorf("%q in %q gives %v, want %v", c.pattern, c.zone, err, c.want)
		}
	}
}

func TestTheSmallestDistance(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-14", "SCH-15")
	now := at(t, "2026-12-12T10:00:00Z")
	for _, c := range []struct {
		pattern string
		runs    int
		want    time.Duration
	}{
		{"*/30 * * * *", 50, 30 * time.Minute},
		{"0,30 9 15 1 *", 50, 30 * time.Minute},
		{"0 9,11 * * *", 50, 2 * time.Hour},
		{"59 23 31 12 *", 1, 0},
		{"0 9 31 2 *", 50, 0},
	} {
		s, err := cron.Parse(c.pattern, "UTC")
		if err != nil {
			t.Fatal(err)
		}
		if got := s.Closest(now, c.runs); got != c.want {
			t.Errorf("%q is %s apart, want %s", c.pattern, got, c.want)
		}
	}
}
