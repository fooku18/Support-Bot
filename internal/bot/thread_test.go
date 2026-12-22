package bot_test

import (
	"context"
	"strings"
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

func slowly(hold time.Duration, steps ...*fakemodel.Reply) fakemodel.Script {
	n := 0
	return func(fakemodel.Request) *fakemodel.Reply {
		if n >= len(steps) {
			return nil
		}
		reply := *steps[n]
		if n++; n == 1 {
			reply.Hold = hold
		}
		return &reply
	}
}

func lookup() tool.Tool {
	return tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "found"}, nil
	})
}

const prefix = "The requester sent this while you were working. Take it into account from now on; where it conflicts with the request, it wins:"

func TestCorrectionReachesTheNextStep(t *testing.T) {
	spec.Covers(t, "CTL-16", "CTL-26")
	b := newBench(t, lookup())
	b.model.SetScript(slowly(700*time.Millisecond, fakemodel.Tool("lookup", struct{}{}), fakemodel.Text("corrected")))
	root := b.mention(rig.Requester, "", "count the orders")
	b.requests(1)
	mention := b.mention(rig.Requester, root, "only those of May")
	reply := b.say(rig.Requester, root, "and in euros")
	b.Slack.RepeatMention(rig.Channel, mention)
	b.posted(root, "corrected")
	b.until(root, "done")
	b.handled()
	requests := b.model.Requests()
	if len(requests) != 2 {
		t.Fatalf("%d model requests: a correction started its own", len(requests))
	}
	var texts []string
	for _, block := range requests[1].Blocks(len(requests[1].Messages) - 1) {
		texts = append(texts, block.Text)
	}
	if len(texts) != 2 || texts[0] != prefix+"\n\nonly those of May" || texts[1] != prefix+"\n\nand in euros" {
		t.Fatalf("the next step reads: %q", texts)
	}
	for _, ts := range []string{mention, reply} {
		if m, _ := b.Slack.Message(rig.Channel, ts); len(m.Reactions["eyes"]) != 1 {
			t.Fatalf("no 👀 on %s", m.Text)
		}
	}
	if n := len(b.Own(root)); n != 1 {
		t.Fatalf("%d posts", n)
	}
}

func TestLateCorrectionIsNamed(t *testing.T) {
	spec.Covers(t, "CTL-17")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_HOLD 1\nSTUB_REPLY as asked")
	b.requests(1)
	b.mention(rig.Requester, root, "STUB_REPLY too late")
	text := b.posted(root, "as asked", "A message you sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies.").Plain()
	if strings.Contains(text, "too late") {
		t.Fatalf("answer: %s", text)
	}
}

func TestUnreadCorrectionSurvives(t *testing.T) {
	spec.Covers(t, "CTL-18")
	t.Run("a restart", func(t *testing.T) {
		b := newBench(t)
		root := b.mention(rig.Requester, "", "STUB_HOLD 5\nSTUB_REPLY first")
		b.requests(1)
		b.say(rig.Requester, root, "STUB_REPLY corrected")
		b.handled()
		b.stop()
		b.start(run.Standard)
		b.posted(root, "corrected")
	})
	t.Run("a question", func(t *testing.T) {
		b := newBench(t)
		script := ask()
		b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) == 1 {
				reply := script(r)
				reply.Hold = 700 * time.Millisecond
				return reply
			}
			return fakemodel.Text("READ " + r.AllText())
		})
		root := b.mention(rig.Requester, "", "deploy?")
		b.requests(1)
		b.say(rig.Requester, root, "after five")
		b.until(root, "waiting")
		b.say(rig.Requester, root, "staging")
		b.posted(root, "READ", "User answered: staging", prefix, "after five")
	})
}

func TestMessageWithFilesIsItsOwnRequest(t *testing.T) {
	spec.Covers(t, "CTL-19")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_HOLD 1\nSTUB_REPLY first")
	b.requests(1)
	b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "STUB_REPLY second", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
	b.mention(rig.Colleague, root, "STUB_REPLY third")
	b.posted(root, "third")
	var order []string
	for _, m := range b.Own(root) {
		words := strings.Fields(m.Text)
		order = append(order, words[len(words)-1])
	}
	if strings.Join(order, " ") != "first second third" {
		t.Fatalf("answers: %v", order)
	}
}

func TestGoingOnWithoutAMention(t *testing.T) {
	spec.Covers(t, "CTL-20", "CTL-21")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY marker amber-7")
	b.posted(root, "marker amber-7")
	b.until(root, "done")
	b.say(rig.Requester, root, `STUB_RECALL amber-\d`)
	b.posted(root, "STUB_RECALL amber-7")
	quiet := func(what string, send func()) {
		t.Helper()
		before := len(b.model.Requests())
		send()
		b.never(what+" started a run", func() bool { return len(b.model.Requests()) != before })
	}
	quiet("a colleague", func() { b.say(rig.Colleague, root, "what does that mean?") })
	quiet("a command without a mention", func() { b.say(rig.Requester, root, "!help") })
	quiet("another app", func() {
		b.Slack.Send(fakeslack.Draft{User: rig.Requester, BotID: "B0E2EOTHER", Channel: rig.Channel, Thread: root, Text: "ping"})
	})
	quiet("a new message", func() { b.say(rig.Requester, "", "good morning") })
	unknown := b.say(rig.Colleague, "", "lunch?")
	quiet("a thread without the bot", func() { b.say(rig.Requester, unknown, "yes") })
	if n := len(b.Slack.Ephemerals(rig.Requester)) + len(b.Slack.Ephemerals(rig.Colleague)); n != 0 {
		t.Fatalf("%d private notes", n)
	}
	_, err := b.DB.Exec(context.Background(), "update channels set auto_replies = false")
	b.Must(err)
	quiet("a reply with automatic replies off", func() { b.say(rig.Requester, root, "and now?") })
}

func TestDeletedMessage(t *testing.T) {
	spec.Covers(t, "CTL-22")
	t.Run("works", func(t *testing.T) {
		b := newBench(t)
		root := b.mention(rig.Requester, "", "STUB_REPLY first")
		b.posted(root, "first")
		second := b.mention(rig.Requester, root, held)
		b.requests(2)
		b.mention(rig.Colleague, root, "STUB_REPLY next")
		b.Slack.Delete(rig.Channel, second)
		b.posted(root, "next")
		if state := b.state(second); state != "done" {
			t.Fatalf("the withdrawn run is %s", state)
		}
		if n := len(b.Own(root)); n != 2 {
			t.Fatalf("%d posts", n)
		}
	})
	t.Run("waits for an answer", func(t *testing.T) {
		b := newBench(t)
		root := b.mention(rig.Requester, "", "STUB_REPLY first")
		b.posted(root, "first")
		b.model.SetScript(ask())
		second := b.mention(rig.Requester, root, "deploy?")
		b.until(second, "waiting")
		b.Slack.Delete(rig.Channel, second)
		b.until(second, "done")
	})
	t.Run("correction", func(t *testing.T) {
		b := newBench(t)
		root := b.mention(rig.Requester, "", "STUB_HOLD 1\nSTUB_REPLY as asked")
		b.requests(1)
		correction := b.mention(rig.Requester, root, "no, stop that")
		b.handled()
		b.Slack.Delete(rig.Channel, correction)
		if text := b.posted(root, "as asked").Plain(); strings.Contains(text, "arrived after I finished") {
			t.Fatalf("a deleted correction is named: %s", text)
		}
	})
}

func TestDeletedThread(t *testing.T) {
	spec.Covers(t, "CTL-23", "CTL-27")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY first")
	b.posted(root, "first")
	second := b.mention(rig.Colleague, root, held)
	b.requests(2)
	b.Slack.Delete(rig.Channel, root)
	b.until(second, "done")
	b.Clock.Advance(11 * time.Second)
	b.mention(rig.Requester, root, "STUB_REPLY third")
	b.told(rig.Requester, "I can’t take this request right now.")
	if n, m := len(b.Own(root)), len(b.model.Requests()); n != 1 || m != 2 {
		t.Fatalf("%d posts, %d model requests", n, m)
	}
}

func TestRefusedMention(t *testing.T) {
	spec.Covers(t, "CTL-27")
	b := newBench(t)
	_, err := b.DB.Exec(context.Background(), "update channels set enabled = false")
	b.Must(err)
	b.mention(rig.Requester, "", "hello")
	b.told(rig.Requester, "I can’t take this request right now.")
	b.never("a refused mention started a run", func() bool { return len(b.model.Requests()) != 0 })
}

func TestStoppedCallsStayKnown(t *testing.T) {
	spec.Covers(t, "CTL-29")
	started := make(chan struct{}, 3)
	b := newBench(t,
		tool.New(tool.Spec{Name: "write_fails", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			return tool.Result{}, context.DeadlineExceeded
		}),
		tool.New(tool.Spec{Name: "write_works", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			started <- struct{}{}
			time.Sleep(300 * time.Millisecond)
			return tool.Result{Text: "issue 42 created"}, nil
		}),
		lookup(),
	)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if len(r.Messages) > 1 {
			return nil
		}
		reply := fakemodel.Tool("write_works", struct{}{})
		reply.Content = append(reply.Content, fakemodel.Tool("lookup", struct{}{}).Content...)
		return reply
	})
	root := b.mention(rig.Requester, "", "create the issue")
	<-started
	b.say(rig.Requester, root, "cancel")
	b.posted(root, "Stopped.")
	b.mention(rig.Requester, root, "STUB_RECALL (issue 42 created|There is no result: the run ended before this call did)")
	b.posted(root, "STUB_RECALL issue 42 created; There is no result: the run ended before this call did")
}

func TestOnlyWhatConcernsTheBotIsKept(t *testing.T) {
	spec.Covers(t, "CTL-32")
	b := newBench(t)
	other := b.say(rig.Colleague, "", "private talk")
	b.say(rig.Requester, other, "private talk")
	root := b.mention(rig.Requester, "", "STUB_REPLY fine")
	b.posted(root, "fine")
	b.say(rig.Colleague, root, "private talk")
	b.handled()
	var kept, texts int
	b.Must(b.DB.QueryRow(context.Background(), "select count(*), count(*) filter (where payload::text like '%private talk%' or payload::text like '%STUB%') from slack_events").Scan(&kept, &texts))
	if kept != 2 || texts != 0 {
		t.Fatalf("%d events are stored, %d with their text; want the mention and the reply below it, without text", kept, texts)
	}
}
