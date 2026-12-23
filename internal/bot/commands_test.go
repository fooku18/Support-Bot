package bot_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b *bench) count(sql string, args ...any) int {
	b.T.Helper()
	var n int
	b.Must(b.DB.QueryRow(context.Background(), sql, args...).Scan(&n))
	return n
}

func (b *bench) notes() string {
	b.T.Helper()
	notes, err := settings.Notes(context.Background(), b.DB, fakeslack.TeamID, rig.Channel)
	b.Must(err)
	var out []string
	for _, n := range notes {
		out = append(out, n.Text)
	}
	return strings.Join(out, "|")
}

func (b *bench) own(thread string, count int) []fakeslack.Message {
	b.T.Helper()
	b.handled()
	posts := b.Own(thread)
	if len(posts) != count {
		b.T.Fatalf("%d posts of the bot, want %d: %+v", len(posts), count, posts)
	}
	return posts
}

func (b *bench) kind(name string) settings.Kind {
	for _, k := range kinds {
		if k.Name == name {
			return k
		}
	}
	b.T.Fatalf("no kind %s", name)
	return settings.Kind{}
}

func (b *bench) assign(kinds ...string) {
	b.T.Helper()
	tools := map[string]string{}
	for _, name := range kinds {
		c, err := rig.Connect(context.Background(), b.Settings, b.kind(name), name, nil, nil)
		b.Must(err)
		tools[name] = c.ID
	}
	_, err := b.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel, tools)
	b.Must(err)
}

func TestACommandIsNoRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-1", "CMD-7")
	b := newBench(t)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(string(r.Raw), "needs a color") {
			return fakemodel.Tool("ask_user", map[string]any{"question": "Which color?"})
		}
		return nil
	})
	working := b.mention(rig.Requester, "", held)
	b.requests(1)
	asking := b.mention(rig.Requester, "", "needs a color")
	b.posted(asking, "Which color?")
	for i, line := range []string{"!help", "!HELP", "`!help`", "help?", "What can you do here?", "\n !help \n"} {
		thread := []string{working, asking}[i%2]
		before := len(b.Own(thread))
		b.mention(rig.Requester, thread, line)
		b.handled()
		if posts := b.Own(thread); len(posts) != before+1 || !strings.Contains(posts[before].Plain(), "What I can do") {
			t.Fatalf("%q posts %+v", line, posts)
		}
	}
	if n := b.count("select count(*) from corrections") + b.count("select count(*) from questions where answer is not null"); n != 0 || b.state(asking) != "waiting" || len(b.model.Requests()) != 2 {
		t.Fatalf("a command changed a request: %d corrections and answers, %s", n, b.state(asking))
	}
}

func TestAnExclamationMarkElsewhereCallsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-2")
	b := newBench(t)
	root := ""
	for i, text := range []string{"please run !mute now", "> !mute", "<@U0E2EAPP01> !mute", "important! !mute"} {
		root = b.mention(rig.Requester, "", text)
		b.posted(root, "STUB_OK")
		b.requests(i + 1)
	}
	b.say(rig.Requester, "", "<@U0E2EAPP01> !help")
	b.say(rig.Requester, root, "!mute")
	b.never("something was called", func() bool {
		return len(b.model.Requests()) != 4 || len(b.Slack.Ephemerals(rig.Requester)) != 0 || len(b.Own(root)) != 1
	})
}

func TestAWrongCommandShowsTheSyntax(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-3", "CMD-7")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY hello")
	b.posted(root, "hello")
	for i, line := range []string{"!forget", "!mute now", "!config please", "!memory forget", "!memory remember", "!memory replace x y", "!memory replace #1", "!memory delete", "!memory delete #1 #2", "!"} {
		b.mention(rig.Requester, root, line)
		rig.Eventually(t, "the syntax for "+line, func() bool { return len(b.Slack.Ephemerals(rig.Requester)) == i+1 })
		told := b.Slack.Ephemerals(rig.Requester)
		if told[i].ThreadTS != root {
			t.Fatalf("%q is answered elsewhere", line)
		}
		if !all(told[i].Text, []string{"!help; ", "!config (", "!mute (", "!unmute (", "!restart (", "!fork &lt;prompt&gt; (", "!feedback [text] (", "!memory [list [page]]; ", "!memory remember &lt;text&gt;", "!memory replace #&lt;id&gt; &lt;text&gt;", "!memory delete #&lt;id&gt;"}) {
			t.Fatalf("%q shows %s", line, told[i].Text)
		}
	}
	b.own(root, 1)
	if b.notes() != "" || b.count("select count(*) from conversations where muted") != 0 || len(b.model.Requests()) != 1 {
		t.Fatal("a wrong command changed something")
	}
}

func TestTheTextOfACommandCountsAsTyped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-4")
	b := newBench(t)
	for line, want := range map[string]string{
		"!memory remember  two\n\n  lines ":                             " two\n\n  lines ",
		"!memory remember\n\tcode &lt;b&gt; &amp;amp;":                  "\tcode <b> &amp;",
		"!Memory  Remember by app *Sent using* <@U0E2EAPP01|Assistant>": "by app",
		"!memory remember Sent using <@U0E2EAPP01> stays":               "Sent using <@U0E2EAPP01> stays",
	} {
		_, err := b.DB.Exec(t.Context(), "delete from channel_notes")
		b.Must(err)
		b.mention(rig.Requester, "", line)
		b.handled()
		if got := b.notes(); got != want {
			t.Fatalf("%q saves %q, want %q", line, got, want)
		}
	}
}

func TestOnlyFullMembersChangeSettingsAndNotes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-5")
	b := newBench(t)
	people := []fakeslack.User{
		{ID: "U0E2EP0011", Name: "guest", Guest: true},
		{ID: "U0E2EP0012", Name: "other", Team: "T0E2EOTHER"},
		{ID: "U0E2EP0013", Name: "robot", Bot: true},
		{ID: "U0E2EP0014", Name: "gone", Deleted: true},
		{ID: "U0E2EP0016", Name: "stranger", Team: "T0E2EOTHER", Grid: []string{"T0E2EOTHER"}},
		{ID: "U0E2EP0015", Name: "grid", Team: "T0E2EOTHER", Grid: []string{"T0E2EOTHER", fakeslack.TeamID}},
	}
	members := []string{fakeslack.BotUser}
	for _, u := range people {
		b.Slack.AddUser(u)
		members = append(members, u.ID)
	}
	b.Slack.SetMembers(rig.Channel, members...)
	for _, u := range people {
		id, full := u.ID, u.Name == "grid"
		root := b.mention(id, "", "!help")
		b.posted(root, "What I can do")
		b.mention(id, root, "!memory remember from "+u.Name)
		b.mention(id, root, "!config")
		entry := b.told(id, "I answer")
		if full {
			b.form(id, entry)
		} else {
			b.use(id, entry)
			rig.Eventually(t, "two refusals", func() bool { return len(b.Slack.Ephemerals(id)) == 3 })
		}
		refused := 0
		for _, e := range b.Slack.Ephemerals(id) {
			if strings.HasPrefix(e.Text, "Only full members of this workspace can change my settings and memory here.") {
				refused++
			}
		}
		if saved := strings.Contains(b.notes(), "from "+u.Name); saved != full || (refused == 0) != full || (len(b.Slack.Views()) == 1) != full {
			t.Fatalf("%s: saved %t, %d refusals, %d forms", u.Name, saved, refused, len(b.Slack.Views()))
		}
	}
}

func (b *bench) use(user string, entry fakeslack.Ephemeral) {
	b.Slack.Click(user, rig.Channel, entry.TS, entry.Buttons()[0])
}

func (b *bench) form(user string, entry fakeslack.Ephemeral) fakeslack.State {
	b.T.Helper()
	before := len(b.Slack.Views())
	b.use(user, entry)
	rig.Eventually(b.T, "the form", func() bool { return len(b.Slack.Views()) > before })
	return b.Slack.Views()[before].State()
}

func (b *bench) submit(user string, fill func(fakeslack.State)) string {
	b.T.Helper()
	views := b.Slack.Views()
	view := views[len(views)-1]
	state := view.State()
	fill(state)
	return string(b.Slack.Submit(user, view.View, state)(10 * time.Second))
}

func TestRightsAreCheckedAtEveryStep(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-6")
	b := newBench(t)
	set := func(guest bool, members ...string) {
		b.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Guest: guest})
		b.Slack.SetMembers(rig.Channel, append(members, fakeslack.BotUser)...)
		b.Clock.Advance(2 * time.Minute)
	}
	b.mention(rig.Requester, "", "!config")
	entry := b.told(rig.Requester, "I answer")
	change := func(s fakeslack.State) { s.Type("part1", "be brief") }
	set(true, rig.Requester)
	b.use(rig.Requester, entry)
	b.told(rig.Requester, "Only full members")
	set(false)
	b.use(rig.Requester, entry)
	b.never("a form opened without the right to", func() bool { return len(b.Slack.Views()) != 0 })
	set(false, rig.Requester)
	b.form(rig.Requester, entry)
	for _, revoke := range []func(){func() { set(true, rig.Requester) }, func() { set(false) }} {
		revoke()
		if answer := b.submit(rig.Requester, change); !strings.Contains(answer, `"response_action":"errors"`) {
			t.Fatalf("a form without the right to save is answered with %s", answer)
		}
	}
	if c, err := b.Settings.Choices(t.Context(), fakeslack.TeamID, rig.Channel); err != nil || c.Instructions != "" {
		t.Fatalf("saved %q, %v", c.Instructions, err)
	}
	set(false, rig.Requester)
	if answer := b.submit(rig.Requester, change); answer != "null" {
		t.Fatalf("the form is answered with %s", answer)
	}
}

func TestAConfirmationSurvivesARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-7", "CMD-8")
	b := newBench(t)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	root := b.mention(rig.Requester, "", "!memory remember one")
	rig.Eventually(t, "the note", func() bool { return b.notes() == "one" })
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > 0 })
	b.stop()
	b.Slack.SetFault(nil)
	b.Clock.Advance(2 * time.Minute)
	b.start(run.Standard)
	b.Slack.Redeliver()
	post := b.own(root, 1)[0]
	if !strings.HasPrefix(post.Text, "<@"+rig.Requester+"> saved note #1.\none") {
		t.Fatal(post.Text)
	}
	b.stop()
	b.start(run.Standard)
	b.own(root, 1)
	if b.notes() != "one" {
		t.Fatal(b.notes())
	}
}

func TestConfirmationsKeepTheirOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-41")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY one")
	b.posted(root, "one")
	posts := len(b.Slack.Calls("chat.postMessage"))
	lost := false
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method != "chat.postMessage" || lost {
			return nil
		}
		lost = true
		return &fakeslack.Fault{}
	})
	b.mention(rig.Requester, root, "!mute")
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > posts })
	b.mention(rig.Requester, root, "!unmute")
	b.mention(rig.Requester, root, "status")
	b.told(rig.Requester, "I’m not working in this thread right now.")
	b.Clock.Advance(2 * time.Minute)
	own := b.own(root, 3)
	if !strings.Contains(own[1].Text, "Muted in this thread") || !strings.Contains(own[2].Text, "Unmuted in this thread") {
		t.Fatalf("the thread ends with %q after %q", own[2].Text, own[1].Text)
	}
}

func TestAConfirmationOutlastsAnOutage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-43")
	log := &problems{}
	b := &bench{Rig: rig.New(t), model: fakemodel.New(1), add: func(*bot.Bot) {}}
	b.Log = slog.New(slog.NewTextHandler(log, nil))
	b.start(run.Standard)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	root := b.mention(rig.Requester, "", "!memory remember one")
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > 0 })
	_, err := b.DB.Exec(t.Context(), "update slack_events set attempts = 50 where handled_at is null")
	b.Must(err)
	rig.Eventually(t, "one more try", func() bool { return strings.Contains(log.all(), "attempt=51 ") })
	b.stop()
	if strings.Contains(log.all(), "given up") {
		t.Fatal("the confirmation was given up")
	}
	b.Slack.SetFault(nil)
	b.Clock.Advance(2 * time.Minute)
	b.start(run.Standard)
	b.posted(root, "saved note #1")
	b.own(root, 1)
}

func TestNoConfirmationInADeletedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-42")
	b := newBench(t)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	root := b.mention(rig.Requester, "", "!memory remember one")
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > 0 })
	b.Slack.Delete(rig.Channel, root)
	b.Clock.Advance(time.Minute)
	b.Slack.SetFault(nil)
	b.own(root, 0)
	if b.notes() != "one" {
		t.Fatalf("the change is gone: %q", b.notes())
	}
}

func TestAnUnconfirmedConfirmationIsLookedFor(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-35")
	for _, c := range []struct {
		name    string
		arrives bool
		posts   int
		calls   int
	}{{"arrived", true, 1, 1}, {"never arrived", false, 1, 2}} {
		t.Run(c.name, func(t *testing.T) {
			b := newBench(t)
			lost := false
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method != "chat.postMessage" || lost {
					return nil
				}
				lost = true
				return &fakeslack.Fault{AfterEffect: c.arrives}
			})
			root := b.mention(rig.Requester, "", "!memory remember one")
			rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) == 1 })
			if !c.arrives {
				rig.Eventually(t, "a look into the thread", func() bool { return len(b.Slack.Calls("conversations.replies")) > 3 })
				b.mention(rig.Requester, root, "!unmute")
				b.told(rig.Requester, "I’m not active in this thread.")
				if n := len(b.Slack.Calls("chat.postMessage")); n != 1 {
					t.Fatalf("posted again after a moment, %d times", n)
				}
				b.Clock.Advance(2 * time.Minute)
			}
			b.own(root, c.posts)
			if n := len(b.Slack.Calls("chat.postMessage")); n != c.calls {
				t.Fatalf("%d posts tried, want %d", n, c.calls)
			}
		})
	}
}

func TestNothingChangesWhileSlackDoesNotSayWho(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-34")
	log := &problems{}
	b := &bench{Rig: rig.New(t), model: fakemodel.New(1), add: func(*bot.Bot) {}}
	b.Log = slog.New(slog.NewTextHandler(log, nil))
	b.start(run.Standard)
	away := true
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.info" && away {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	root := b.mention(rig.Requester, "", "!memory remember one")
	rig.Eventually(t, "a try that fails", func() bool { return b.notes() != "" || strings.Contains(log.all(), "slack event failed") })
	if b.notes() != "" {
		t.Fatal("saved without knowing who asked")
	}
	away = false
	b.posted(root, "saved note #1")
	b.mention(rig.Requester, "", "!config")
	entry := b.told(rig.Requester, "I answer")
	b.form(rig.Requester, entry)
	away = true
	b.Clock.Advance(2 * time.Minute)
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("part1", "be brief") }); answer != "" {
		t.Fatalf("a form that could not be handled is acknowledged with %s", answer)
	}
}

func TestCommandsAreNoContext(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-10")
	b := newBench(t)
	root := b.say(rig.Colleague, "", "the shop is slow")
	b.mention(rig.Requester, root, "!memory remember amber")
	b.posted(root, "saved note #1")
	b.mention(rig.Requester, root, "!memory")
	b.posted(root, "Channel memory")
	b.mention(rig.Requester, root, "STUB_REPLY hello")
	b.posted(root, "hello")
	b.mention(rig.Requester, root, "!mute")
	b.posted(root, "Muted")
	b.mention(rig.Requester, root, "!unmute")
	b.mention(rig.Requester, root, "!restart")
	b.posted(root, "Restarted by")
	b.mention(rig.Requester, root, "STUB_REPLY again")
	b.posted(root, "again")
	for _, r := range b.requests(2) {
		text := ""
		for i := range r.Messages {
			for _, block := range r.Blocks(i) {
				text += block.Text
			}
		}
		if !strings.Contains(text, "the shop is slow") {
			t.Fatalf("the thread is missing:\n%s", text)
		}
		for _, word := range []string{"!memory", "saved note", "Channel memory", "!mute", "Muted", "!restart", "Restarted", "Unmuted"} {
			if strings.Contains(text, word) {
				t.Fatalf("the model reads %q:\n%s", word, text)
			}
		}
	}
}

func TestHelpNamesToolsQuestionsAndCommands(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-11", "CMD-9")
	b := newBench(t)
	b.stop()
	b.add = func(intake *bot.Bot) {
		intake.OnConfig(func(context.Context, settings.Channel) (bot.Part, error) {
			return bot.Part{Tools: []bot.Tool{{Name: "<!here> docs", Works: true, Ask: "What is <b>?"}, {Name: "broken docs"}}}, nil
		})
	}
	b.start(run.Standard)
	b.assign("gitlab", "slack")
	_, err := b.DB.Exec(t.Context(), "update connections set problem = 'refused' where kind = 'gitlab'")
	b.Must(err)
	_, err = b.Settings.SetCrossPost(t.Context(), rig.Actor, fakeslack.TeamID, true)
	b.Must(err)
	post := b.posted(b.mention(rig.Requester, "", "!help"), "What I can do")
	var blocks []struct {
		Text     struct{ Type, Text string }
		Elements []struct{ Text string }
	}
	b.Must(json.Unmarshal(post.Blocks, &blocks))
	for i, want := range []string{
		"Mention me with a question and I answer in its thread. I can also summarize a thread and chart numbers you share.\nAsk me to share a summary in another public channel",
		"*Tools here*\nSlack · &lt;!here&gt; docs",
		"*Not available here*\nGitLab · Datadog\nAssign a ready connection on the Tools tab in the <https://lumi.example.com/workspaces/" + fakeslack.TeamID + "/channels/" + rig.Channel + "/tools|channel settings>.",
		"*Try asking*\n• Has anyone reported this error before?\n• What is &lt;b&gt;?\n• What did we decide in this thread?",
	} {
		if got := blocks[i].Text.Text; !strings.Contains(got, want) || (i == 1 && got != want) {
			t.Fatalf("part %d:\n%s\nwant:\n%s", i, blocks[i].Text.Text, want)
		}
	}
	if line := blocks[4].Elements[0].Text; line != "`!config` channel settings · `!feedback` to the people who run me · `!memory` channel notes · in a thread: `!mute` `!unmute` `!restart` `!fork &lt;prompt&gt;`" {
		t.Fatal(line)
	}
}

func TestEveryServerHasItsLabel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-44", "CMD-9")
	b := newBench(t)
	var ids []string
	for slug, label := range map[string]string{"docs": "Docs <!here>", "notes": "Team notes", "wiki": "Old <wiki>"} {
		c, err := rig.Connect(t.Context(), b.Settings, b.kind(settings.Remote), label, map[string]any{"slug": slug}, nil)
		b.Must(err)
		ids = append(ids, c.ID)
	}
	b.Must(rig.GiveServers(t.Context(), b.Settings, rig.Channel, ids...))
	_, err := b.DB.Exec(t.Context(), "update connections set problem = 'refused' where label = 'Old <wiki>'")
	b.Must(err)
	post := b.posted(b.mention(rig.Requester, "", "!help"), "What I can do")
	var blocks []struct{ Text struct{ Text string } }
	b.Must(json.Unmarshal(post.Blocks, &blocks))
	if got, want := blocks[1].Text.Text, "*Tools here*\nMCP server Docs &lt;!here&gt; · MCP server Team notes"; got != want {
		t.Errorf("!help says %q, want %q", got, want)
	}
	if n := strings.Count(post.Plain(), "What is on the servers?"); n != 1 {
		t.Errorf("the question for a server stands there %d times", n)
	}
	_, entry := b.configure(rig.Requester, "")
	if !strings.Contains(entry.Text, "I use 3 tools") || !strings.HasSuffix(entry.Text, "\n⚠ 1 tool is not working: MCP server Old &lt;wiki&gt;") {
		t.Errorf("!config says %q", entry.Text)
	}
}
