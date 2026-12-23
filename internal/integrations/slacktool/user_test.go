package slacktool_test

import (
	"strings"
	"testing"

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
	const sam = `{"user":{"id":"U0E2EP0010","name":"sam","realName":"Sam Sample","displayName":"sam","title":"Engineer","email":"sam@example.com","timeZone":"Europe/Berlin","isBot":false,"isDeleted":false,"isRestricted":false,"isAdmin":true}}`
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
