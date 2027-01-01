package slacktool_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

const elsewhere = "C0E2EC0002"

type bench struct {
	*rig.Desk
	searches *slacktool.Actions
	folded   func(team, channel, thread string) map[string]string
}

func newBench(t *testing.T) *bench {
	t.Helper()
	r := rig.New(t)
	searches := slacktool.NewActions(r.Clock.Now)
	r.Slack.AddChannel(fakeslack.Channel{ID: elsewhere, Name: "incidents", Members: []string{fakeslack.BotUser, rig.Requester, rig.Colleague}})
	b := &bench{searches: searches, folded: func(string, string, string) map[string]string { return nil }}
	b.Desk = r.Use(slacktool.Integration(slacktool.Slack{
		Guard: r.Guard, Settings: r.Settings, People: slackapi.NewPeople(r.Clock.Now), Actions: searches, Log: r.Log, Now: r.Clock.Now,
		Folded: func(_ context.Context, team, channel, thread string) (map[string]string, error) {
			return b.folded(team, channel, thread), nil
		},
	}), nil, nil)
	return b
}

func (b *bench) hear() {
	b.T.Helper()
	slack, err := b.Guard.Slack(b.T.Context(), fakeslack.TeamID)
	b.Must(err)
	_, err = slack.Identity(b.T.Context())
	b.Must(err)
}

func (b *bench) open(link string) (text string, refused bool) {
	b.T.Helper()
	quoted, _ := json.Marshal(link)
	result := b.Call(slacktool.Link, `{"permalink":`+string(quoted)+`}`)
	return result.Text, result.Error
}

func (b *bench) fault(f fakeslack.Fault, method, param, value string) {
	b.Slack.SetFault(func(m string, p url.Values) *fakeslack.Fault {
		if m == method && p.Get(param) == value {
			return &f
		}
		return nil
	})
}

func same(t *testing.T, got, want string) {
	t.Helper()
	var one, other any
	if err := json.Unmarshal([]byte(got), &one); err != nil {
		t.Fatalf("%v: %s", err, got)
	}
	if err := json.Unmarshal([]byte(want), &other); err != nil {
		t.Fatalf("%v: %s", err, want)
	}
	a, _ := json.MarshalIndent(one, "", " ")
	b, _ := json.MarshalIndent(other, "", " ")
	if !bytes.Equal(a, b) {
		t.Errorf("got\n%s\nwant\n%s", a, b)
	}
}

func TestALinkGivesTheThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-1", "SLT-11")
	b := newBench(t)
	root := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, BotID: "B0E2E00099", BotName: "alarm", Attachments: json.RawMessage(`[{"title":"Error rate","text":"High on checkout"}]`)})
	first := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: "ask <@" + rig.Outsider + ">, a &lt; b"})
	gone := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: "gone"})
	last := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Requester, Text: "solved"})
	b.Slack.Delete(elsewhere, gone)
	want := func(linked string) string {
		mark := map[string]string{linked: `,"linked":true`}
		return fmt.Sprintf(`{"channelId":"%s","threadTs":"%s","omitted":0,"truncated":false,"names":{"%s":"requester","%s":"colleague","%s":"outsider"},"messages":[
			{"ts":"%s","date":"%s","userId":null,"botName":"alarm","text":"Error rate\nHigh on checkout"%s},
			{"ts":"%s","date":"%s","userId":"%s","botName":null,"text":"ask <@%s>, a < b"%s},
			{"ts":"%s","date":"%s","userId":"%s","botName":null,"text":"solved"%s}]}`,
			elsewhere, root, rig.Requester, rig.Colleague, rig.Outsider,
			root, slackapi.Date(root), mark[root], first, slackapi.Date(first), rig.Colleague, rig.Outsider, mark[first], last, slackapi.Date(last), rig.Requester, mark[last])
	}
	for linked, link := range map[string]string{
		root:  fakeslack.Permalink(elsewhere, root, ""),
		first: "<" + strings.ReplaceAll(fakeslack.Permalink(elsewhere, first, root), "&", "&amp;") + "|this>",
		last:  fakeslack.Permalink(elsewhere, last, root) + " ",
	} {
		text, refused := b.open(link)
		if refused {
			t.Fatalf("%s: %s", link, text)
		}
		same(t, text, want(linked))
	}
}

func TestWhichChannelsAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-2", "SLT-3")
	b := newBench(t)
	const hidden = "channel_unavailable: The linked channel cannot be read from here. It is private, a direct message, or not visible to the bot. A private channel can only be read from within that channel. Ask the user to paste the message."
	both, bot := []string{fakeslack.BotUser, rig.Requester}, []string{fakeslack.BotUser, rig.Colleague}
	flag := func(name string, value any) map[string]any { return map[string]any{name: value} }
	for i, c := range []struct {
		what    string
		channel fakeslack.Channel
		want    string
	}{
		{"private", fakeslack.Channel{Private: true, Members: both}, hidden},
		{"private, requester elsewhere", fakeslack.Channel{Private: true, Members: bot}, hidden},
		{"private, bot elsewhere", fakeslack.Channel{Private: true, Members: []string{rig.Requester}}, hidden},
		{"private and shared", fakeslack.Channel{Private: true, Shared: true, Members: both}, hidden},
		{"nobody knows whether it is private", fakeslack.Channel{Members: both, Flags: flag("is_private", nil)}, hidden},
		{"direct message", fakeslack.Channel{Members: both, Flags: flag("is_im", true)}, hidden},
		{"group message", fakeslack.Channel{Members: both, Flags: flag("is_mpim", true)}, hidden},
		{"shared", fakeslack.Channel{Shared: true, Members: both}, "shared_channel: The linked channel is shared with another organization"},
		{"shared in the organization", fakeslack.Channel{Members: both, Flags: flag("is_org_shared", true)}, "shared_channel: "},
		{"maybe about to be shared", fakeslack.Channel{Members: both, Flags: flag("is_pending_ext_shared", nil)}, "shared_channel: "},
		{"without the bot", fakeslack.Channel{Members: []string{rig.Requester}}, "bot_not_member: "},
		{"without the requester", fakeslack.Channel{Members: bot}, "requester_not_member: "},
	} {
		c.channel.ID, c.channel.Name = fmt.Sprintf("C0E2EC01%02d", i), "place"
		b.Slack.AddChannel(c.channel)
		ts := b.Slack.Send(fakeslack.Draft{Channel: c.channel.ID, User: rig.Colleague, Text: "the plan"})
		text, refused := b.open(fakeslack.Permalink(c.channel.ID, ts, ""))
		if !refused || !strings.HasPrefix(text, c.want) || c.want == hidden && text != hidden || strings.Contains(text, "the plan") {
			t.Errorf("%s: %s", c.what, text)
		}
	}
	if text, _ := b.open(fakeslack.Permalink("C0E2EC0999", "1700000000.123456", "")); text != hidden {
		t.Errorf("a channel that does not exist: %s", text)
	}
}

func TestAPrivateOrSharedChannelIsReadFromInside(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-2")
	for what, kind := range map[string]fakeslack.Channel{"private": {Private: true}, "shared": {Shared: true}, "private and shared": {Private: true, Shared: true}} {
		b := newBench(t)
		const own, other = "C0E2EC0003", "C0E2EC0004"
		for _, id := range []string{own, other} {
			kind.ID, kind.Name, kind.Members = id, "closed", []string{fakeslack.BotUser, rig.Requester}
			b.Slack.AddChannel(kind)
			b.Must(b.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: id, Name: "closed", Private: kind.Private, Shared: kind.Shared}))
		}
		used, err := b.Settings.Connections(t.Context(), fakeslack.TeamID)
		b.Must(err)
		_, err = b.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, own, map[string]string{"slack": used[0].ID})
		b.Must(err)
		source := b.Slack.Send(fakeslack.Draft{Channel: own, User: rig.Requester, Text: "go"})
		inside := *b
		inside.Desk = b.By(access.Subject{Team: fakeslack.TeamID, Channel: own, Thread: source, User: rig.Requester, Source: source})
		link := func(channel string) string {
			return fakeslack.Permalink(channel, b.Slack.Send(fakeslack.Draft{Channel: channel, User: rig.Colleague, Text: "the plan"}), "")
		}
		if text, refused := inside.open(link(own)); refused || !strings.Contains(text, "the plan") {
			t.Errorf("%s, its own channel: %s", what, text)
		}
		if text, refused := inside.open(link(elsewhere)); refused || !strings.Contains(text, "the plan") {
			t.Errorf("%s, a public channel: %s", what, text)
		}
		if text, refused := inside.open(link(other)); !refused || strings.Contains(text, "the plan") {
			t.Errorf("%s, another such channel: %s", what, text)
		}
	}
}

func TestAccessIsCheckedAfterTheRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-4")
	b := newBench(t)
	ts := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "the plan"})
	hold := make(chan struct{})
	b.fault(fakeslack.Fault{Hold: hold}, "conversations.replies", "channel", elsewhere)
	go func() {
		defer close(hold)
		rig.Eventually(t, "the read", func() bool {
			for _, c := range b.Slack.Calls("conversations.replies") {
				if c.Params.Get("channel") == elsewhere {
					return true
				}
			}
			return false
		})
		b.Slack.SetMembers(elsewhere, fakeslack.BotUser)
	}()
	if text, refused := b.open(fakeslack.Permalink(elsewhere, ts, "")); !refused || !strings.HasPrefix(text, "requester_not_member: ") {
		t.Errorf("read by somebody who has left meanwhile: %s", text)
	}
}

func TestALongThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-1", "SLT-16")
	b := newBench(t)
	type read struct {
		Messages []struct {
			TS, Text string
			Linked   bool
		}
		Omitted   int
		Truncated bool
	}
	thread := func(text string, replies int) (root, last string) {
		root = b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: text})
		for range replies {
			last = b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: text})
		}
		return root, last
	}
	open := func(root, linked string) (out read) {
		t.Helper()
		text, _ := b.open(fakeslack.Permalink(elsewhere, linked, root))
		b.Must(json.Unmarshal([]byte(text), &out))
		if n := len(text); n > 25_000 {
			t.Errorf("%d bytes", n)
		}
		return out
	}
	root, last := thread("short", 650)
	got := open(root, last)
	if n := len(got.Messages); n != 50 || got.Omitted != 551 || !got.Truncated || got.Messages[0].TS != root || got.Messages[49].TS != last || !got.Messages[49].Linked {
		t.Errorf("%d messages, %d omitted, truncated %v", n, got.Omitted, got.Truncated)
	}
	root, last = thread(strings.Repeat("ä", 5_000), 4)
	got = open(root, last)
	if n := len(got.Messages); n != 2 || got.Omitted != 3 || !got.Truncated || got.Messages[0].TS != root || !got.Messages[1].Linked || len(got.Messages[1].Text) != 8_000+len("…") {
		t.Errorf("%d long messages, %d omitted, truncated %v", n, got.Omitted, got.Truncated)
	}
}

func TestNothingBehindTheLink(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-15")
	b := newBench(t)
	root := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "a"})
	reply := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: "b"})
	alone := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "c"})
	b.Slack.Delete(elsewhere, reply)
	b.Slack.Delete(elsewhere, alone)
	for _, link := range []string{fakeslack.Permalink(elsewhere, reply, root), fakeslack.Permalink(elsewhere, alone, ""), fakeslack.Permalink(elsewhere, "1700000000.123456", "")} {
		if text, refused := b.open(link); !refused || text != "message_not_found: The linked message was not found: it was deleted or the link is incomplete." {
			t.Errorf("%s: %s", link, text)
		}
	}
	good := fakeslack.Permalink(elsewhere, root, "")
	for _, link := range []string{
		"#incidents", "https://example.com/archives/" + elsewhere + "/p1700000000123456", strings.Replace(good, "https", "http", 1), strings.Replace(good, "slack.com", "slack.com.example.com", 1),
		strings.Replace(good, "e2e.", "me@e2e.", 1), strings.Replace(good, elsewhere, "D0E2EC0002", 1), good + "?thread_ts=1", good + "?thread_ts=" + root + "&cid=C0E2EC0009", strings.TrimRight(good, "0123456789"),
	} {
		if text, refused := b.open(link); !refused || !strings.HasPrefix(text, "permalink must be a Slack message link such as ") {
			t.Errorf("%s: %s", link, text)
		}
	}
	if n := len(b.Slack.Calls("conversations.info")); n > 8 {
		t.Errorf("%d checks of channels, also for what is no link", n)
	}
}

func TestSearchFindsWhatALinkMayNotOpen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-9")
	b := newBench(t)
	b.searches.Keep(access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: b.Slack.Channel(rig.Channel)[0].TS, User: rig.Requester}, b.Slack.Action(rig.Requester))
	b.Slack.SetMembers(elsewhere, fakeslack.BotUser)
	ts := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "the plan"})
	text, _ := b.open(fakeslack.Permalink(elsewhere, ts, ""))
	hint := regexp.MustCompile("^requester_not_member: The linked channel is a public channel .* query `([^`]+)`.* permalink contains `(p[0-9]+)`").FindStringSubmatch(text)
	if hint == nil {
		t.Fatalf("no hint: %s", text)
	}
	quoted, _ := json.Marshal(hint[1])
	if found := b.Call(slacktool.Search, `{"query":`+string(quoted)+`}`); found.Error || !strings.Contains(found.Text, hint[2]) || !strings.Contains(found.Text, "the plan") {
		t.Errorf("%s finds %s", hint[1], found.Text)
	}
	b.Slack.Lack("search:read.public")
	b.hear()
	if text, _ := b.open(fakeslack.Permalink(elsewhere, ts, "")); text != "requester_not_member: The asking user is not a member of the linked channel, so it is not read for them. They can join it or paste the message." {
		t.Errorf("without search: %s", text)
	}
}

func TestALinkToAThreadWithFoldedMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-13", "SLT-1")
	b := newBench(t)
	b.hear()
	root := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "show cents"})
	own := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: fakeslack.BotUser, BotID: fakeslack.BotID, Text: "Replaced: Prices show cents."})
	person := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: "fine"})
	b.folded = func(team, channel, thread string) map[string]string {
		if team != fakeslack.TeamID || channel != elsewhere || thread != root {
			t.Errorf("asked for %s %s %s", team, channel, thread)
		}
		return map[string]string{own: "**Prices show cents.** The whole old result.", person: "never"}
	}
	for _, link := range []string{fakeslack.Permalink(elsewhere, root, ""), fakeslack.Permalink(elsewhere, own, root)} {
		text, refused := b.open(link)
		if refused || !strings.Contains(text, "The whole old result.") || strings.Contains(text, "Replaced: ") || strings.Contains(text, "never") || !strings.Contains(text, `"fine"`) {
			t.Errorf("%s shows %s", link, text)
		}
	}
	for i := range 700 {
		b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: rig.Colleague, Text: fmt.Sprint("reply ", i)})
	}
	late := b.Slack.Send(fakeslack.Draft{Channel: elsewhere, Thread: root, User: fakeslack.BotUser, BotID: fakeslack.BotID, Text: "Replaced: late."})
	b.folded = func(string, string, string) map[string]string {
		return map[string]string{own: "early", late: "The late old result."}
	}
	if text, refused := b.open(fakeslack.Permalink(elsewhere, late, root)); refused || !strings.Contains(text, "The late old result.") || strings.Contains(text, "Replaced: ") {
		t.Errorf("a message beyond the pages shows %s", text)
	}
}
