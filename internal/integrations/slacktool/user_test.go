package slacktool_test

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/spec"
)

func TestPeople(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-10")
	b := newBench(t)
	b.Slack.AddUser(fakeslack.User{ID: "U0E2EP0010", Name: "sam", RealName: "Sam Sample", Title: "Engineer", Email: "sam@example.com", Admin: true})
	b.Slack.AddUser(fakeslack.User{ID: "U0E2EP0011", Name: "guest", Guest: true})
	b.Slack.AddUser(fakeslack.User{ID: "U0E2EP0012", Name: "left", Deleted: true})
	b.Slack.AddUser(fakeslack.User{Email: "broken@example.com"})
	b.Clock.StopAt(time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC))
	const sam = `{"user":{"id":"U0E2EP0010","name":"sam","realName":"Sam Sample","displayName":"sam","title":"Engineer","email":"sam@example.com","timeZone":"Europe/Berlin","localTime":"2026-07-01T12:00:00+02:00","isBot":false,"isDeleted":false,"isRestricted":false,"isAdmin":true}}`
	for _, c := range [][2]string{
		{"slack_get_user", `{"user":"U0E2EP0010"}`},
		{"slack_get_user", `{"user":"<@U0E2EP0010>"}`},
		{"slack_get_user", `{"user":"<@U0E2EP0010|sam>"}`},
		{"slack_lookup_user_by_email", `{"email":"sam@example.com"}`},
	} {
		same(t, b.Call(c[0], c[1]).Text, sam)
	}
	for id, want := range map[string]string{"U0E2EP0011": `"isRestricted":true`, "U0E2EP0012": `"isDeleted":true`, fakeslack.BotUser: `"isBot":true`} {
		if text := b.Call("slack_get_user", `{"user":"`+id+`"}`).Text; !strings.Contains(text, want) || strings.Contains(text, "email") {
			t.Errorf("%s: %s", id, text)
		}
	}
	for _, c := range [][3]string{
		{"slack_get_user", `{"user":"U0E2EP0099"}`, "No Slack user matches in this workspace."},
		{"slack_lookup_user_by_email", `{"email":"nobody@example.com"}`, "No Slack user matches in this workspace."},
		{"slack_get_user", `{"user":"sam"}`, "The call was not made: "},
		{"slack_lookup_user_by_email", `{"email":"broken@example.com"}`, "Slack could not be read right now; do not retry in this turn."},
	} {
		if result := b.Call(c[0], c[1]); !result.Error || !strings.HasPrefix(result.Text, c[2]) {
			t.Errorf("%s: %s", c[1], result.Text)
		}
	}
	b.fault(fakeslack.Fault{Error: "missing_scope"}, "users.lookupByEmail", "email", "sam@example.com")
	if result := b.Call("slack_lookup_user_by_email", `{"email":"sam@example.com"}`); !result.Error || !strings.HasPrefix(result.Text, "Slack refused the lookup: the bot token lacks the needed scope") {
		t.Errorf("without the scope: %s", result.Text)
	}
}

func TestTheLocalTimeOfAPerson(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-20")
	b := newBench(t)
	for _, c := range []struct {
		name     string
		zone     any
		at, want string
	}{
		{"the last second before summer time", "Europe/Berlin", "2026-03-29T00:59:59Z", "2026-03-29T01:59:59+01:00"},
		{"summer time begins", "Europe/Berlin", "2026-03-29T01:00:00Z", "2026-03-29T03:00:00+02:00"},
		{"the last second of summer time", "Europe/Berlin", "2026-10-25T00:59:59Z", "2026-10-25T02:59:59+02:00"},
		{"summer time ends", "Europe/Berlin", "2026-10-25T01:00:00Z", "2026-10-25T02:00:00+01:00"},
		{"a place that changes on another day", "America/New_York", "2026-03-08T07:00:00Z", "2026-03-08T03:00:00-04:00"},
		{"a change of half an hour", "Australia/Lord_Howe", "2026-04-04T15:00:00Z", "2026-04-05T01:30:00+10:30"},
		{"no time zone", nil, "2026-07-01T10:00:00Z", ""},
		{"a time zone nobody knows", "Example/Nowhere", "2026-07-01T10:00:00Z", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			at, err := time.Parse(time.RFC3339, c.at)
			b.Must(err)
			b.Clock.StopAt(at)
			b.Slack.AddUser(fakeslack.User{ID: "U0E2EP0010", Name: "sam", Flags: map[string]any{"tz": c.zone}})
			var got struct{ User struct{ LocalTime string } }
			b.Read("slack_get_user", `{"user":"U0E2EP0010"}`, &got)
			if got.User.LocalTime != c.want {
				t.Errorf("gives %q, want %q", got.User.LocalTime, c.want)
			}
		})
	}
}

func TestSlackDoesNotAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-14")
	b := newBench(t)
	link := fakeslack.Permalink(elsewhere, b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Requester, Text: "a"}), "")
	for want, fault := range map[string]fakeslack.Fault{
		"Slack rate limit reached; do not retry now.":                                    {RetryAfter: 60},
		"Slack could not be read right now; do not retry in this turn.":                  {Status: 502},
		"Slack rejected the workspace's bot token (revoked or the app was uninstalled).": {Error: "token_revoked"},
	} {
		for _, c := range [][5]string{
			{"conversations.replies", "channel", elsewhere, slacktool.Link, `{"permalink":"` + link + `"}`},
			{"conversations.history", "channel", rig.Channel, slacktool.Threads, `{}`},
			{"users.info", "user", "U0E2EP0099", "slack_get_user", `{"user":"U0E2EP0099"}`},
		} {
			b.fault(fault, c[0], c[1], c[2])
			if result := b.Call(c[3], c[4]); !result.Error || !strings.HasPrefix(result.Text, want) {
				t.Errorf("%s: %s", c[3], result.Text)
			}
		}
	}
}
