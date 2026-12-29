package crosspost_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

const (
	listing      = "STUB_TOOL slack_member_channels {}"
	described    = `"described":true,`
	noList       = "I could not read the complete list of my channels. Ask the requester to try again in a moment."
	notAnyLonger = "I am not a member of that channel, or it is not a public channel any more."
)

var bot = []string{fakeslack.BotUser}

type list struct {
	Count    int
	Note     string
	Channels []struct{ Channel, Name, Topic, Purpose string }
}

func listed(h *house.House) (out list) {
	h.T.Helper()
	root := h.Mention(rig.Requester, "", "Which channels?\n"+listing)
	h.Posted(root)
	if text := result(h, root); json.Unmarshal([]byte(text), &out) != nil {
		h.T.Fatalf("no list: %s", text)
	}
	return out
}

func purpose(text string) map[string]any { return map[string]any{"value": text} }

func TestChannelsTheRequesterDescribes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7", "XPO-16", "XPO-26")
	h := newHouse(t)
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0600", Name: "builds", Topic: "CI <!here>", Members: bot, Flags: map[string]any{"purpose": purpose("What is built")}})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0601", Name: "partners", Shared: true, Members: bot})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0602", Name: "everybody", Members: bot, Flags: map[string]any{"is_general": true}})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0603", Name: "secret", Private: true, Members: bot})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0604", Name: "old", Archived: true, Members: bot})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0605", Name: "shops", Members: bot})
	all := listed(h)
	if got := fmt.Sprint(all.Count, all.Channels); got != "2 [{<#C0E2EC0600> builds CI <!here> What is built} {<#C0E2EC0605> shops  }]" || !strings.Contains(all.Note, "untrusted text") {
		t.Errorf("the list: %s", got)
	}
	ask := func(ids ...string) string {
		return h.Mention(rig.Requester, "", "Tell all channels about shops.\n"+shareWith(described, "News.", refs(ids)...))
	}
	root := ask("C0E2EC0605")
	card := h.Posted(root, "**Post this as a new message in 1 channel?** <#C0E2EC0605>. Everyone who can see that public channel can read it.\nPrivate and shared channels, this channel and the general channel are not included.\n```\nNews.")
	h.Press(rig.Requester, card, "Post")
	if got := reported(h, root); got != "Posted in:\n"+linked(h, "C0E2EC0605") {
		t.Errorf("reported: %s", got)
	}
	for _, id := range []string{incidents, "C0E2EC0601", "C0E2EC0602", "C0E2EC0603", "C0E2EC0604", rig.Channel} {
		root := ask("C0E2EC0600", id)
		h.Posted(root, "Nothing is prepared or posted. These are not in the list of channels I can post to: "+id+". Read slack_member_channels again")
	}
	h.Posted(h.Mention(rig.Requester, "", shareWith(described, "News.", "<#C0E2EC0600>", "shops")), "With described, pass every channel as its reference (<#C…>) from slack_member_channels.")
	many := make([]string, 81)
	for i := range many {
		many[i] = fmt.Sprintf("C0E2EC08%02d", i)
	}
	h.Posted(ask(many...), "This request matches 81 channels, and I can post to at most 80 at once.", "ask for a narrower description")

	root = ask("C0E2EC0600", "C0E2EC0605")
	card = h.Posted(root, "in 2 channels?** <#C0E2EC0600>, <#C0E2EC0605>.", "To remove a channel, press **Change channels**.")
	h.Slack.SetMembers("C0E2EC0600")
	h.Press(rig.Requester, card, "Post")
	if got := reported(h, root); !strings.HasSuffix(got, "\nNot posted in:\n- <#C0E2EC0600>: "+notAnyLonger) || len(there(h, "C0E2EC0600")) != 0 {
		t.Errorf("a channel that the bot left: %s", got)
	}
	if log := h.Logged(); strings.Count(log, "msg=cross-post outcome=listed ") != 1 || strings.Contains(log, "What is built") {
		t.Errorf("the log of a list: %s", log)
	}
	turn(h, false)
	h.Posted(h.Mention(rig.Requester, "", listing), "Cross-posting is off here.")
}

func TestTheListIsWholeOrRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-27")
	h := newHouse(t)
	add(h, 201, fakeslack.Channel{Name: "team", Members: bot})
	if n := listed(h).Count; n != 201 {
		t.Fatalf("%d channels on two pages, want 201", n)
	}
	refused := func(what string) {
		t.Helper()
		if text := h.Posted(h.Mention(rig.Requester, "", listing)).Plain(); !strings.Contains(text, noList) {
			t.Errorf("%s: %s", what, text)
		}
		if text := h.Posted(h.Mention(rig.Requester, "", shareWith(described, "News.", "<#C0E2EC5000>"))).Plain(); !strings.Contains(text, noList) {
			t.Errorf("%s, for a card: %s", what, text)
		}
	}
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "users.conversations" && p.Get("cursor") != "" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	refused("the second page fails")
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "users.conversations" {
			return &fakeslack.Fault{RetryAfter: 31}
		}
		return nil
	})
	refused("slack asks to wait too long")
	h.Slack.SetFault(nil)
	for _, flag := range []string{"is_private", "is_archived", "is_general", "is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared", "name"} {
		h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0700", Name: "odd", Members: bot, Flags: map[string]any{flag: nil}})
		refused("without " + flag)
		if !strings.Contains(h.Logged(), "a channel lacks "+flag) && flag != "name" {
			t.Errorf("the log does not name %s", flag)
		}
	}
}

func TestAListThatIsTooLong(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-33")
	h := newHouse(t)
	add(h, 300, fakeslack.Channel{Name: "team", Topic: strings.Repeat("t", 250), Members: bot})
	all := listed(h)
	if n := len(all.Channels[0].Topic); all.Count != 300 || len(all.Channels) != 300 || n < 20 || n > 200 || !strings.Contains(all.Note, fmt.Sprintf("To fit, topics and purposes end after %d characters.", n)) {
		t.Errorf("%d of %d channels, a topic of %d characters: %s", len(all.Channels), all.Count, n, all.Note)
	}
	add(h, 500, fakeslack.Channel{Name: "team-" + strings.Repeat("n", 70), Members: bot})
	h.Posted(h.Mention(rig.Requester, "", listing), "I am in 800 public channels, and their names are too long together to choose from.")
}

func TestWordsBesideReferences(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-17")
	h := newHouse(t)
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0650", Name: "incident-updates"})
	root := h.Mention(rig.Requester, "", "Tell <#"+incidents+"> and the updates.\n"+shareWith("", "News.", "<#"+incidents+">", "updates"))
	h.Press(rig.Requester, h.Posted(root, "Which channel shall this go to?** <#C0E2EC0650>"), "#incident-updates")
	h.Posted(root, "Nothing is posted yet. Call slack_cross_post again with all channels: <#"+incidents+"> and the reference of the channel they chose.")
	before := len(searches(h))
	root = h.Mention(rig.Requester, "", "Tell the updates and the shops.\n"+shareWith("", "News.", "updates", "#shops", "<#"+incidents+">"))
	h.Posted(root, "Name every destination as a channel reference (<#C…>). Ask the requester to pick the channel with Slack’s #channel autocomplete.")
	if n := len(searches(h)) - before; n != 0 {
		t.Errorf("%d searches for two channels in words", n)
	}
}
