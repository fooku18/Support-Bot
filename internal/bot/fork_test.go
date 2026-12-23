package bot_test

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func (b *bench) roots(count int) []fakeslack.Message {
	b.T.Helper()
	rig.Eventually(b.T, "the first message of the new thread", func() bool { return len(b.forks()) >= count })
	out := b.forks()
	if len(out) != count {
		b.T.Fatalf("%d new threads, want %d", len(out), count)
	}
	return out
}

func (b *bench) forks() (out []fakeslack.Message) {
	for _, m := range b.Slack.Channel(rig.Channel) {
		if m.FromApp() && m.ThreadTS == "" && !m.Deleted {
			out = append(out, m)
		}
	}
	return out
}

func (b *bench) answered(root, want string) {
	b.T.Helper()
	rig.Eventually(b.T, "an answer with "+want, func() bool {
		return slices.ContainsFunc(b.Own(root), func(m fakeslack.Message) bool { return m.TS != root && strings.Contains(m.Plain(), want) })
	})
}

func (b *bench) forkOf(user, thread, prompt string) (source, root string) {
	b.T.Helper()
	before := len(b.forks())
	source = b.Mention(user, thread, "!fork "+prompt)
	return source, b.roots(before + 1)[before].TS
}

func firstText(r fakemodel.Request) string {
	text := ""
	for _, block := range r.Blocks(len(r.Messages) - 1) {
		text += block.Text
	}
	return text
}

func TestForkContinuesInANewThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-1", "FRK-2", "FRK-3", "FRK-5")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY amber-582")
	b.Posted(old, "amber-582")
	prompt := " STUB_REPLY <!here> goes on\n\n  &amp;lt;b&amp;gt; *bold* <@" + rig.Outsider + ">"
	source, root := b.forkOf(rig.Colleague, old, strings.NewReplacer("<!here>", "&lt;!here&gt;").Replace(prompt))
	b.answered(root, "goes on")
	link := b.Posted(old, "Continued in <"+fakeslack.Permalink(rig.Channel, root, "")+">.")
	first, _ := b.Slack.Message(rig.Channel, root)
	lead := ":twisted_rightwards_arrows: <@" + rig.Colleague + "> continued <" + strings.ReplaceAll(fakeslack.Permalink(rig.Channel, source, old), "&", "&amp;") + "|a thread> here:"
	shown := "STUB_REPLY <!here> goes on\n\n  &lt;b&gt; *bold* <@" + rig.Outsider + ">"
	var blocks []struct{ Text struct{ Type, Text string } }
	b.Must(json.Unmarshal(first.Blocks, &blocks))
	if len(blocks) != 2 || blocks[0].Text.Type != "mrkdwn" || blocks[0].Text.Text != lead || blocks[1].Text.Type != "plain_text" || blocks[1].Text.Text != shown {
		t.Fatalf("%s\nwant %s", first.Blocks, lead)
	}
	if !strings.HasPrefix(first.Text, lead+"\n") || strings.Contains(first.Text, "<!here>") || strings.Contains(first.Text, "<@"+rig.Outsider) || len(b.Own(old)) != 2 {
		t.Fatalf("%s\n%s", first.Text, link.Text)
	}
	if text := firstText(b.requests(2)[1]); !strings.Contains(text, "Requester: <@"+rig.Colleague+">") || !strings.Contains(text, "\n\n STUB_REPLY <!here> goes on\n\n  &lt;b&gt; *bold* <@"+rig.Outsider+">") {
		t.Fatalf("the request is not the prompt as typed:\n%s", text)
	}
	b.Say(rig.Colleague, root, held)
	b.requests(3)
	b.Say(rig.Colleague, root, "stop")
	b.Posted(root, "Stopped by <@"+rig.Colleague+">.")
	b.Mention(rig.Requester, old, "STUB_REPLY the old one goes on")
	b.Posted(old, "the old one goes on")
}

func TestForkOfABusyOrMutedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-6", "FRK-7")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", held)
	b.requests(1)
	_, err := b.DB.Exec(t.Context(), "update conversations set private = true")
	b.Must(err)
	b.command(rig.Requester, old, "!mute")
	b.Slack.AddUser(fakeslack.User{ID: "U0E2EP0011", Name: "guest", Guest: true})
	b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester, "U0E2EP0011")
	_, root := b.forkOf("U0E2EP0011", old, "STUB_REPLY elsewhere")
	b.answered(root, "elsewhere")
	if b.state(old) != "working" || b.Count("select count(*) from conversations where private") != 2 || b.Count("select count(*) from conversations where muted and thread_ts = $1", old) != 1 || b.Count("select count(*) from conversations where muted") != 1 {
		t.Fatalf("the old thread is %s", b.state(old))
	}
}

func TestForkIsNotPossible(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-8")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(old, "one")
	strange := b.Say(rig.Colleague, "", "nothing for the bot")
	for _, c := range []struct {
		thread, text, want string
		files              []fakeslack.File
	}{
		{"", "!fork go on", "`!fork` works inside a thread", nil},
		{strange, "!fork go on", "I’m not active in this thread; mention me in a new message instead.", nil},
		{old, "!fork go on", "can’t carry files", []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("a")}}},
		{old, "!fork \n ", "Add what the new thread is about: `<@" + fakeslack.BotUser + "> !fork &lt;prompt&gt;`.", nil},
		{old, "!fork <#C0E2EOTHER|other> go on", "Forking to another channel is not supported yet", nil},
	} {
		before := len(b.Slack.Ephemerals(rig.Requester))
		b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: c.thread, Text: "<@" + fakeslack.BotUser + "> " + c.text, Files: c.files})
		rig.Eventually(t, "a note for "+c.text, func() bool { return len(b.Slack.Ephemerals(rig.Requester)) > before })
		if note := b.Slack.Ephemerals(rig.Requester)[before]; !strings.Contains(note.Text, c.want) {
			t.Fatalf("%q: %s", c.text, note.Text)
		}
	}
	b.roots(0)
	b.own(old, 1)
	_, root := b.forkOf(rig.Requester, old, "<#"+rig.Channel+"|alerts> STUB_REPLY here")
	b.answered(root, "here")
}

func TestForkHappensOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-9")
	for _, c := range []struct {
		name    string
		arrives bool
		restart bool
	}{{"the answer got lost", true, false}, {"the message got lost", false, false}, {"a restart after the message", true, true}} {
		t.Run(c.name, func(t *testing.T) {
			b := newBench(t)
			old := b.Mention(rig.Requester, "", "STUB_REPLY one")
			b.Posted(old, "one")
			posts := len(b.Slack.Calls("chat.postMessage"))
			lost := false
			hold := make(chan struct{})
			b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if c.restart && method == "chat.getPermalink" && lost {
					return &fakeslack.Fault{Hold: hold, Status: 503}
				}
				if method != "chat.postMessage" || lost || p.Get("thread_ts") != "" {
					return nil
				}
				lost = true
				if c.restart {
					return nil
				}
				return &fakeslack.Fault{AfterEffect: c.arrives}
			})
			b.Mention(rig.Requester, old, "!fork STUB_REPLY goes on")
			rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > posts })
			if c.restart {
				b.roots(1)
				b.stop()
				close(hold)
				b.Slack.SetFault(nil)
				b.start(run.Standard)
				b.Slack.Redeliver()
			}
			if !c.arrives {
				rig.Eventually(t, "a look into the channel", func() bool { return len(b.Slack.Calls("conversations.history")) > 1 })
				b.roots(0)
				b.Mention(rig.Requester, old, "!unmute")
				b.Told(rig.Requester, "Not muted.")
				b.Clock.Advance(2 * time.Minute)
			}
			root := b.roots(1)[0].TS
			b.answered(root, "goes on")
			b.Posted(old, "Continued in")
			b.own(old, 2)
			b.roots(1)
			b.own(root, 2)
			b.requestCount(2)
			b.Slack.Redeliver()
			b.requestCount(2)
			b.roots(1)
		})
	}
}

func TestAForkThatHasToWaitHoldsUpNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-9")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(old, "one")
	posts := len(b.Slack.Calls("chat.postMessage"))
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && p.Get("thread_ts") == "" {
			return &fakeslack.Fault{RetryAfter: 300}
		}
		return nil
	})
	b.Mention(rig.Requester, old, "!fork go on")
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > posts })
	b.Mention(rig.Requester, old, "!unmute")
	b.Told(rig.Requester, "Not muted.")
}

func TestAForkThatSlackNeverConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-15")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(old, "one")
	posts := len(b.Slack.Calls("chat.postMessage"))
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && p.Get("thread_ts") == "" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	b.Mention(rig.Requester, old, "!fork go on")
	rig.Eventually(t, "the first try", func() bool { return len(b.Slack.Calls("chat.postMessage")) > posts })
	_, err := b.DB.Exec(t.Context(), "update slack_events set attempts = 50 where handled_at is null")
	b.Must(err)
	b.Told(rig.Requester, "Slack did not confirm", "may still appear", "Nothing runs in it")
	b.own(old, 1)
	b.requestCount(1)
}

func TestTheMarkOfPrivateDataGoesAlong(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-7", "CMD-31")
	b := newBench(t, tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "a private number"}, nil
	}))
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		if len(b.model.Requests()) == 1 {
			return fakemodel.Tool("lookup", struct{}{})
		}
		return nil
	})
	private := func(thread string) bool {
		return b.Count("select count(*) from conversations where private and thread_ts = $1", thread) == 1
	}
	old := b.Mention(rig.Requester, "", "look it up")
	b.Posted(old, "STUB_OK")
	b.until(old, "done")
	_, first := b.forkOf(rig.Requester, old, "STUB_REPLY first")
	b.answered(first, "first")
	_, second := b.forkOf(rig.Requester, first, "STUB_REPLY second")
	b.answered(second, "second")
	b.until(second, "done")
	b.command(rig.Requester, second, "!restart")
	b.Posted(second, "Restarted by")
	other := b.Mention(rig.Requester, "", "STUB_REPLY unrelated")
	b.Posted(other, "unrelated")
	if !private(old) || !private(first) || !private(second) || private(other) {
		t.Fatalf("private: old %t, fork %t, fork of the fork after a restart %t, another thread %t", private(old), private(first), private(second), private(other))
	}
}

func TestForkWithoutALink(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-10", "FRK-12")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(old, "one")
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.getPermalink" {
			return &fakeslack.Fault{Error: "message_not_found"}
		}
		return nil
	})
	_, root := b.forkOf(rig.Requester, old, strings.Repeat("🙂", 251))
	b.Posted(old, "Continued in a new thread.")
	first, _ := b.Slack.Message(rig.Channel, root)
	if want := ":twisted_rightwards_arrows: <@" + rig.Requester + "> continued a thread here:\n" + strings.Repeat("🙂", 249) + "…"; first.Text != want {
		t.Fatalf("%s", first.Text)
	}
	_, root = b.forkOf(rig.Requester, old, strings.Repeat("x", 500))
	if first, _ := b.Slack.Message(rig.Channel, root); !strings.HasSuffix(first.Text, strings.Repeat("x", 500)) {
		t.Fatalf("%s", first.Text)
	}
}

func TestForkIsRetriedWithTheWholePrompt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-3")
	b := newBench(t)
	old := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(old, "one")
	var again atomic.Bool
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if !again.Load() {
			return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "CUT"}}, StopReason: "max_tokens"}
		}
		return fakemodel.Text("second try")
	})
	prompt := "a long story " + strings.Repeat("and more ", 200) + "the end"
	_, root := b.forkOf(rig.Requester, old, prompt)
	b.Posted(root, "Press Try again")
	b.until(root, "done")
	again.Store(true)
	b.Say(rig.Requester, root, "continue")
	b.Posted(root, "second try")
	requests := b.model.Requests()
	if !slices.ContainsFunc(requests[len(requests)-1].Blocks(len(requests[len(requests)-1].Messages)-1), func(block fakemodel.Block) bool { return strings.Contains(block.Text, prompt) }) {
		t.Fatal("the second try lacks the prompt")
	}
}
