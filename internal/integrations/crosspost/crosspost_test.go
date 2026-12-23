package crosspost_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	incidents = "C0E2EC0002"
	unknown   = "C0E2EC0099"
)

func newHouse(t *testing.T) *house.House {
	t.Helper()
	h := house.New(t)
	h.Tools = func(run.Run) []tool.Tool { return []tool.Tool{crosspost.Tool(h.Guard, h.Log)} }
	turn(h, true)
	h.Slack.AddChannel(fakeslack.Channel{ID: incidents, Name: "incidents", Members: []string{rig.Outsider}})
	return h
}

func turn(h *house.House, on bool) {
	h.T.Helper()
	_, err := h.Settings.SetCrossPost(context.Background(), rig.Actor, fakeslack.TeamID, on)
	h.Must(err)
}

func share(channel, text string) string {
	quoted, _ := json.Marshal(text)
	return fmt.Sprintf(`STUB_TOOL slack_cross_post {"channel":"%s","text":%s}`, channel, strings.NewReplacer(`\u003c`, "<", `\u003e`, ">", `\u0026`, "&").Replace(string(quoted)))
}

func there(h *house.House, channel string) []fakeslack.Message {
	return slices.DeleteFunc(h.Slack.Channel(channel), func(m fakeslack.Message) bool { return !m.FromApp() })
}

func press(h *house.House, user string, m fakeslack.Message, label string) {
	h.T.Helper()
	for _, b := range m.Buttons() {
		if b.Text == label {
			h.Slack.Click(user, rig.Channel, m.TS, b)
			return
		}
	}
	h.T.Fatalf("no button %s: %s", label, m.Plain())
}

func carded(h *house.House, text string) (root string, card fakeslack.Message) {
	h.T.Helper()
	root = h.Mention(rig.Requester, "", "Tell <#"+incidents+"|incidents>.\n"+share(incidents, text))
	return root, h.Posted(root, "Post this as a new message in <#"+incidents+">?")
}

func attribution(root string) string {
	return "Shared at the request of <@" + rig.Requester + "> from <" + fakeslack.Permalink(rig.Channel, root, "") + "|a thread> in <#" + rig.Channel + ">"
}

func TestASummaryGoesToAnotherChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-1", "XPO-2", "XPO-3", "XPO-5", "XPO-6", "XPO-16")
	h := newHouse(t)
	const start = "Orders *fail* since <!date^1797930000^{time}|9:00>, see <https://example.com/x|the graph> and <#C0E2EC0009>.\n```\ncode\n```\n"
	const written = "Orders *fail* since <!date^1797930000^{time}|9:00>, see <https://example.com/x|the graph> and <#C0E2EC0009>.\r\n```\r\ncode\n```\n" +
		"<@U0E2EP0002|@colleague>, <@U0E2EP0003>, <!subteam^S0E2EG0001|@ops><!subteam^S0E2EG0001> and <@U0E2EP0001|<@U0E2EP0002>>: @herenow <!here><!channel|x><!group><! everyone\\|x><! subteam^S0E2EG0001>, @@here, a@here.example, key xoxb-" + "0123456789-SYNTHETIC0"
	const want = start + "colleague, U0E2EP0003, ops and U0E2EP0002: @herenow , here, a@here.example, key [redacted]"
	root, card := carded(h, written)
	if !house.Has(card.Plain(), "````\n"+want+"\n\n"+attribution(root)+"\n````", "Everyone who can see that public channel can read it.", "Requested by <@"+rig.Requester+">. Source thread: "+fakeslack.Permalink(rig.Channel, root, "")) {
		t.Fatalf("the card:\n%s\nwant:\n%s", card.Plain(), want)
	}
	if b := card.Buttons(); len(b) != 2 || b[0].Text != "Post" || b[1].Text != "Cancel" {
		t.Errorf("buttons: %v", b)
	}
	if n := len(there(h, incidents)); n != 0 {
		t.Fatal("it is posted before Post")
	}
	press(h, rig.Requester, card, "Post")
	h.Posted(root, `{"posted":true,"channel":"<#`+incidents+`>","link":"`)
	h.Idle()
	all := there(h, incidents)
	if len(all) != 1 {
		t.Fatalf("%d posts", len(all))
	}
	post := all[0]
	var blocks []struct {
		Text     struct{ Text string }
		Elements []struct{ Text string }
	}
	h.Must(json.Unmarshal(post.Blocks, &blocks))
	if post.ThreadTS != "" || post.Text != want || len(blocks) != 2 || blocks[0].Text.Text != want || blocks[1].Elements[0].Text != attribution(root) {
		t.Errorf("posted in %q: %s\n%s", post.ThreadTS, post.Text, post.Blocks)
	}
	if link := fakeslack.Permalink(incidents, post.TS, ""); !strings.Contains(h.Own(root)[1].Plain(), link) {
		t.Errorf("the answer lacks %s: %s", link, h.Own(root)[1].Plain())
	}
	log := h.Logged()
	for _, outcome := range []string{"prepared", "sent"} {
		if n := strings.Count(log, "msg=cross-post outcome="+outcome+" "); n != 1 {
			t.Errorf("%d lines for %s: %s", n, outcome, log)
		}
	}
	if !strings.Contains(log, "source="+rig.Channel+" destination="+incidents+" requester="+rig.Requester) || strings.Contains(log, "the graph") {
		t.Errorf("log: %s", log)
	}
}

func TestOnlyTheRequestersPostPosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-4", "XPO-16")
	h := newHouse(t)
	root, card := carded(h, "News.")
	press(h, rig.Colleague, card, "Post")
	h.Told(rig.Colleague, "Only the person who asked can answer this question.")
	h.Say(rig.Requester, root, "Post")
	h.Posted(root, "Nothing was posted: only the requester's Post button posts it. The answer (untrusted text): Post")
	h.Idle()
	press(h, rig.Requester, card, "Post")
	h.Idle()
	root, card = carded(h, "News.")
	press(h, rig.Requester, card, "Cancel")
	h.Posted(root, "Nothing was posted: only the requester's Post button posts it.")
	root, old := carded(h, "News.")
	h.Mention(rig.Requester, root, "Something else, tell <#"+incidents+">.\n"+share(incidents, "Other news."))
	h.Posted(root, "Other news.")
	press(h, rig.Requester, old, "Post")
	h.Idle()
	if all := there(h, incidents); len(all) != 0 {
		t.Fatalf("posted: %s", all[0].Plain())
	}
	if n := strings.Count(h.Logged(), "msg=cross-post outcome=declined"); n != 2 {
		t.Errorf("%d lines for 2 cards that were declined", n)
	}
}

func TestWhereNothingIsPosted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-6", "XPO-8", "XPO-12", "XPO-15", "XPO-16")
	h := newHouse(t)
	const (
		unavailable = "I cannot post in that channel. I post only in public channels of this workspace that are not archived or restricted."
		shared      = "That channel is shared beyond this workspace."
		general     = "I do not cross-post to the workspace’s general channel."
		notNamed    = "That channel is not named in this thread. Ask the requester to pick it with Slack’s #channel autocomplete"
	)
	everybody := []string{fakeslack.BotUser, rig.Requester}
	for i, c := range []struct {
		what    string
		channel fakeslack.Channel
		want    string
	}{
		{"private", fakeslack.Channel{Private: true, Members: everybody}, unavailable},
		{"private and foreign", fakeslack.Channel{Private: true}, unavailable},
		{"archived", fakeslack.Channel{Archived: true, Members: everybody}, unavailable},
		{"read-only", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_read_only": true}}, unavailable},
		{"direct message", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_im": true}}, unavailable},
		{"without its kind", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_private": nil}}, unavailable},
		{"shared", fakeslack.Channel{Members: everybody, Shared: true}, shared},
		{"shared in the organization", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_org_shared": true}}, shared},
		{"about to be shared", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_pending_ext_shared": true}}, shared},
		{"maybe shared", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_pending_ext_shared": nil}}, shared},
		{"general", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_general": true}}, general},
		{"maybe general", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_general": nil}}, general},
	} {
		c.channel.ID, c.channel.Name = fmt.Sprintf("C0E2EC01%02d", i), strings.ReplaceAll(c.what, " ", "-")
		h.Slack.AddChannel(c.channel)
		root := h.Mention(rig.Requester, "", "Tell <#"+c.channel.ID+">.\n"+share(c.channel.ID, "News."))
		if got := h.Posted(root, "STUB_TOOL_RESULT").Plain(); !strings.Contains(got, c.want) {
			t.Errorf("%s: %s", c.what, got)
		}
		if n := len(there(h, c.channel.ID)); n != 0 {
			t.Errorf("%s: %d posts", c.what, n)
		}
	}
	named := "Tell <#" + incidents + ">.\n"
	for what, c := range map[string][2]string{
		"unknown":        {"Tell <#" + unknown + ">.\n" + share(unknown, "News."), unavailable},
		"this channel":   {"Tell <#" + rig.Channel + ">.\n" + share(rig.Channel, "News."), "That is this channel: answer here instead."},
		"not named":      {share(incidents, "News."), notNamed},
		"a name":         {named + share("#incidents", "News."), notNamed},
		"nothing":        {named + share(incidents, " <!here><!channel>\n"), "The summary is empty."},
		"too long":       {named + share(incidents, strings.Repeat("ä", 1870)), "The summary is too long: the message may have at most 2,000 characters"},
		"as long as may": {named + share(incidents, strings.Repeat("ä", 1800)), "Post this as a new message in"},
	} {
		root := h.Mention(rig.Requester, "", c[0])
		if got := h.Posted(root).Plain(); !strings.Contains(got, c[1]) {
			t.Errorf("%s: %s", what, got)
		}
	}
	h.Idle()
	if n := len(there(h, incidents)); n != 0 {
		t.Errorf("%d posts", n)
	}
	if log := h.Logged(); strings.Count(log, "msg=cross-post outcome=refused ") != 18 || !strings.Contains(log, "reason=channel_unavailable") {
		t.Errorf("%d refusals in the log, want 18", strings.Count(log, "msg=cross-post outcome=refused "))
	}
}

func TestTheChecksAreRepeatedBeforeThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7", "XPO-9", "XPO-12")
	for what, c := range map[string]struct {
		change func(h *house.House)
		want   string
	}{
		"switched off": {func(h *house.House) { turn(h, false) }, "Cross-posting is off here."},
		"the source is shared now": {func(h *house.House) {
			h.Slack.SetShared(rig.Channel, true)
			h.Must(h.Settings.TurnOn(h.T.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
		}, "I can only cross-post from a public channel of this workspace"},
		"the requester is a guest": {func(h *house.House) {
			h.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Guest: true})
		}, "Only full members of this workspace who are in this channel"},
		"the destination is private now": {func(h *house.House) {
			h.Slack.AddChannel(fakeslack.Channel{ID: incidents, Name: "incidents", Private: true, Members: []string{fakeslack.BotUser}})
		}, "I cannot post in that channel."},
		"slack does not answer": {func(h *house.House) {
			h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if method == "conversations.info" && p.Get("channel") == incidents {
					return &fakeslack.Fault{Error: "internal_error"}
				}
				return nil
			})
		}, "I could not check the channels right now."},
	} {
		t.Run(what, func(t *testing.T) {
			h := newHouse(t)
			root, card := carded(h, "News.")
			h.Idle()
			c.change(h)
			press(h, rig.Requester, card, "Post")
			h.Idle()
			if n := h.Count("select count(*) from tool_results where result->>'text' like 'Nothing was posted. ' || $1 || '%'", c.want); n != 1 {
				t.Errorf("%d refusals with %q in the thread %s", n, c.want, root)
			}
			if n := len(there(h, incidents)); n != 0 {
				t.Errorf("%d posts", n)
			}
			root = h.Mention(rig.Requester, "", "Tell <#"+incidents+">.\n"+share(incidents, "News."))
			h.Posted(root, "STUB_TOOL_RESULT "+c.want)
		})
	}
}

func TestASourceThatIsSharedWhileTheCardIsOpen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-9", "ACC-11")
	h := newHouse(t)
	root, card := carded(h, "News.")
	h.Idle()
	h.Slack.SetShared(rig.Channel, true)
	press(h, rig.Requester, card, "Post")
	h.Idle()
	if n := len(there(h, incidents)); n != 0 {
		t.Errorf("%d posts in the destination", n)
	}
	if n := len(h.Own(root)); n != 1 {
		t.Errorf("%d posts in a channel nobody confirmed", n)
	}
}

func TestAPostNobodyConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-11")
	const unsure = "Slack did not confirm whether the message was posted. It is never posted again on its own: tell the requester to check the other channel before asking again."
	h := newHouse(t)
	root, card := carded(h, "News.")
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && p.Get("channel") == incidents {
			return &fakeslack.Fault{AfterEffect: true}
		}
		return nil
	})
	press(h, rig.Requester, card, "Post")
	h.Posted(root, unsure)
	h.Idle()
	if n := len(there(h, incidents)); n != 1 || !strings.Contains(h.Logged(), "msg=cross-post outcome=uncertain ") {
		t.Fatalf("%d posts", n)
	}
	h.Slack.SetFault(nil)
	root, card = carded(h, "Other news.")
	h.Idle()
	h.Stop()
	_, err := h.DB.Exec(context.Background(), "insert into effects (key, state) select 'tool:' || run_id || ':' || call_id, 'started' from questions where answer is null")
	h.Must(err)
	h.Start()
	press(h, rig.Requester, card, "Post")
	h.Posted(root, unsure)
	h.Idle()
	if n := len(there(h, incidents)); n != 1 {
		t.Fatalf("%d posts after a stop in the middle of the second", n)
	}
}

func TestSlackRefusesThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-12", "XPO-13", "XPO-14")
	h := newHouse(t)
	const scope = "A workspace admin can add the `chat:write.public` scope to the Slack app and reinstall it in the workspace, or someone can invite me to that channel."
	try := func(want string) {
		t.Helper()
		root, card := carded(h, "News.")
		press(h, rig.Requester, card, "Post")
		h.Posted(root, want)
		h.Idle()
	}
	h.Slack.Lack("chat:write.public")
	try("Nothing was posted. I am not a member of that channel, and this Slack app cannot post in channels it has not joined. " + scope)
	_, err := h.DB.Exec(t.Context(), "update workspaces set scopes = 'chat:write,channels:read'")
	h.Must(err)
	root := h.Mention(rig.Requester, "", "Tell <#"+incidents+">.\n"+share(incidents, "News."))
	h.Posted(root, scope)
	h.Slack.SetMembers(incidents, fakeslack.BotUser)
	try(`{"posted":true`)
	fault := func(f fakeslack.Fault, method string) {
		h.Slack.SetFault(func(m string, p url.Values) *fakeslack.Fault {
			if m == method && p.Get("channel") == incidents {
				return &f
			}
			return nil
		})
	}
	fault(fakeslack.Fault{Error: "restricted_action_thread_only_channel"}, "chat.postMessage")
	try("Nothing was posted. I cannot post in that channel.")
	fault(fakeslack.Fault{Error: "msg_blocks_too_long"}, "chat.postMessage")
	try("Nothing was posted. Slack refused the post.")
	if n := len(there(h, incidents)); n != 1 {
		t.Fatalf("%d posts, want the one that was allowed", n)
	}
	fault(fakeslack.Fault{Hold: make(chan struct{})}, "chat.getPermalink")
	root, card := carded(h, "News.")
	begun := time.Now()
	press(h, rig.Requester, card, "Post")
	h.Posted(root, `{"posted":true,"channel":"<#`+incidents+`>","tell":"Tell the requester it was posted in <#`+incidents+`>."}`)
	if took := time.Since(begun); took > 12*time.Second {
		t.Errorf("it waits %s for a link", took)
	}
	if n := len(there(h, incidents)); n != 2 {
		t.Errorf("%d posts", n)
	}
}
