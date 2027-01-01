package follow

import (
	"strings"
	"testing"
	"time"

	"lumi/internal/coding/publish"
	"lumi/internal/cron"
	"lumi/internal/gitlabapi"
	"lumi/internal/spec"
)

func TestWhenAReminderIsDue(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-42", "WCH-44")
	for name, c := range map[string]struct {
		updated, now, zone string
		days               int
	}{
		"three working days":                 {"2027-03-01T10:00:00Z", "2027-03-04T10:00:00Z", "UTC", 3},
		"a second less":                      {"2027-03-01T10:00:01Z", "2027-03-04T10:00:00Z", "UTC", 0},
		"ten working days":                   {"2027-03-01T10:00:00Z", "2027-03-15T10:00:00Z", "UTC", 10},
		"a second more":                      {"2027-03-01T09:59:59Z", "2027-03-15T10:00:00Z", "UTC", 0},
		"years":                              {"1999-03-01T10:00:00Z", "2027-03-04T10:00:00Z", "UTC", 0},
		"no time at all":                     {"0001-01-01T00:00:00Z", "2027-03-04T10:00:00Z", "UTC", 0},
		"a weekend between":                  {"2027-03-04T10:00:00Z", "2027-03-08T16:00:00Z", "UTC", 0},
		"three days around a weekend":        {"2027-03-04T10:00:00Z", "2027-03-09T10:00:00Z", "UTC", 3},
		"from a Saturday":                    {"2027-03-06T23:00:00Z", "2027-03-10T16:59:59Z", "UTC", 0},
		"from a Saturday to Thursday":        {"2027-03-06T23:00:00Z", "2027-03-11T09:00:00Z", "UTC", 3},
		"whole days only":                    {"2027-03-01T09:00:00Z", "2027-03-05T08:59:59Z", "Europe/Berlin", 3},
		"on a Saturday":                      {"2027-03-01T10:00:00Z", "2027-03-06T10:00:00Z", "UTC", 0},
		"on a Sunday":                        {"2027-03-01T10:00:00Z", "2027-03-07T10:00:00Z", "UTC", 0},
		"before nine":                        {"2027-03-01T05:00:00Z", "2027-03-04T08:59:59Z", "UTC", 0},
		"at nine":                            {"2027-03-01T05:00:00Z", "2027-03-04T09:00:00Z", "UTC", 3},
		"before five":                        {"2027-03-01T05:00:00Z", "2027-03-04T16:59:59Z", "UTC", 3},
		"at five":                            {"2027-03-01T05:00:00Z", "2027-03-04T17:00:00Z", "UTC", 0},
		"night in the zone":                  {"2027-03-01T01:00:00Z", "2027-03-04T10:00:00Z", "America/Los_Angeles", 0},
		"day in the zone":                    {"2027-03-01T10:00:00Z", "2027-03-04T22:00:00Z", "America/Los_Angeles", 3},
		"already Saturday in the zone":       {"2027-03-01T10:00:00Z", "2027-03-05T20:30:00Z", "Pacific/Auckland", 0},
		"already Monday in the zone":         {"2027-03-02T10:00:00Z", "2027-03-07T21:00:00Z", "Pacific/Auckland", 3},
		"the clock went forward on a Sunday": {"2027-03-25T09:00:00Z", "2027-03-30T08:00:00Z", "Europe/Berlin", 3},
		"an offset and fractions":            {"2027-03-01T12:00:00.123+02:00", "2027-03-04T10:00:01Z", "UTC", 3},
		"empty":                              {"", "2027-03-04T10:00:00Z", "UTC", 0},
		"invalid":                            {"last Monday", "2027-03-04T10:00:00Z", "UTC", 0},
		"in the future":                      {"2027-03-04T10:00:01Z", "2027-03-04T10:00:00Z", "UTC", 0},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			now, err := time.Parse(time.RFC3339, c.now)
			if err != nil {
				t.Fatal(err)
			}
			zone, err := cron.Zone(c.zone)
			if err != nil {
				t.Fatal(err)
			}
			days, due := quietDays(c.updated, now, zone)
			if due != (c.days > 0) || due && days != c.days {
				t.Errorf("due is %t after %d days, want %d", due, days, c.days)
			}
		})
	}
}

func TestAReminderMentionsNoApp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-43")
	r := &request{Project: "group/app", Number: 1, URL: "https://gitlab.example.com/group/app/-/merge_requests/1", User: "B0123456789"}
	m := &publish.MergeRequest{MergeRequest: gitlabapi.MergeRequest{Title: "Round prices"}}
	text := r.reminder(m, verdict{ready: true}, 4)
	if strings.Contains(text, "<@") || !strings.HasPrefix(text, "The merge request ") {
		t.Errorf("an app is told %q", text)
	}
	r.User = "U0123456789"
	if text := r.reminder(m, verdict{ready: true}, 4); !strings.HasPrefix(text, "<@U0123456789> The merge request ") {
		t.Errorf("a person is told %q", text)
	}
}
