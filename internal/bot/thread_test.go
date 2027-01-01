package bot_test

import (
	"context"
	"io"
	"strings"
	"sync"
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

func inTurn(steps ...*fakemodel.Reply) fakemodel.Script {
	n := 0
	return func(fakemodel.Request) *fakemodel.Reply {
		if n++; n > len(steps) {
			return nil
		}
		return steps[n-1]
	}
}

func lookup() tool.Tool {
	return tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "found"}, nil
	})
}

const prefix = "The requester sent this while you were working. Take it into account from now on; where it conflicts with the request or with an earlier message, it wins:"

func TestCorrectionReachesTheNextStep(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-16")
	b := newBench(t, lookup())
	b.model.SetScript(inTurn(fakemodel.Tool("lookup", struct{}{}), fakemodel.Text("corrected")))
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "count the orders")
	b.requests(1)
	mention := b.Mention(rig.Requester, root, "only those of May")
	reply := b.Mention(rig.Requester, root, "and in euros")
	b.Slack.RepeatMention(rig.Channel, mention)
	b.handled()
	resume()
	b.Posted(root, "corrected")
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

func TestReplyCorrectsOnlyWhatAReplyStarted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-16", "CTL-35")
	b := newBench(t)
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.requests(1)
	remark := b.Say(rig.Requester, root, "yes, let us do that")
	b.Told(rig.Requester, "A run is active in this thread. Mention me to add to it, or reply `stop` to stop it.")
	b.handled()
	resume()
	if text := b.Posted(root, "first").Plain(); strings.Contains(text, "arrived after I finished") {
		t.Fatalf("a remark corrected the run: %s", text)
	}
	b.until(root, "done")
	resume = b.model.Pause()
	second := b.Say(rig.Requester, root, "STUB_REPLY second")
	b.requests(2)
	correction := b.Say(rig.Requester, root, "STUB_REPLY in euros")
	b.handled()
	resume()
	b.Posted(root, "in euros")
	b.until(second, "done")
	for ts, want := range map[string]int{remark: 0, correction: 1} {
		if m, _ := b.Slack.Message(rig.Channel, ts); len(m.Reactions["eyes"]) != want {
			t.Fatalf("%q has %d 👀, want %d", m.Text, len(m.Reactions["eyes"]), want)
		}
	}
	if n, posts := len(b.model.Requests()), len(b.Own(root)); n != 3 || posts != 2 {
		t.Fatalf("%d model requests, %d posts", n, posts)
	}
}

func TestReplyChangesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-14")
	b := newBench(t, lookup(), change(func() {}))
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.Posted(root, "first")
	b.until(root, "done")
	second := b.Say(rig.Requester, root, "STUB_LENGTH")
	b.until(second, "done")
	b.Say(rig.Requester, root, "continue")
	b.requests(tries + 2)
	b.until(second, "done")
	rig.Eventually(t, "the end of the second try", func() bool { return len(b.Own(root)) == 3 })
	b.Say(rig.Requester, root, "cancel")
	b.handled()
	b.Mention(rig.Requester, root, "STUB_REPLY last")
	requests := b.requests(2*tries + 2)
	for i, want := range map[int]bool{0: true, 1: false, tries + 1: false, 2*tries + 1: true} {
		if requests[i].HasTool("change") != want || !requests[i].HasTool("lookup") {
			t.Fatalf("request %d offers the changing tool: %v, want %v", i, !want, want)
		}
	}
}

func TestLateCorrectionIsNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-17")
	b := newBench(t)
	b.stop()
	oneStep := run.Standard
	oneStep.Steps = 1
	b.start(oneStep)
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "STUB_REPLY as asked")
	b.requests(1)
	b.Mention(rig.Requester, root, "STUB_REPLY too late")
	b.handled()
	resume()
	text := b.Posted(root, "as asked", "A message that was sent while I was working arrived after I finished, so this answer does not include it. Mention me again if it still applies.").Plain()
	if strings.Contains(text, "too late") {
		t.Fatalf("answer: %s", text)
	}
}

func TestUnreadCorrectionSurvives(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-18")
	t.Run("a restart", func(t *testing.T) {
		b := newBench(t)
		resume := b.model.Pause()
		root := b.Mention(rig.Requester, "", "STUB_REPLY first")
		b.requests(1)
		b.Mention(rig.Requester, root, "STUB_REPLY corrected")
		b.handled()
		b.stop()
		resume()
		b.start(run.Standard)
		b.Posted(root, "corrected")
		if n := len(b.model.Requests()); n != 2 {
			t.Fatalf("%d model requests: the first after the restart was without the correction", n)
		}
	})
	t.Run("a question", func(t *testing.T) {
		b := newBench(t)
		script := ask()
		b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) == 1 {
				return script(r)
			}
			return fakemodel.Text("READ " + r.AllText())
		})
		resume := b.model.Pause()
		root := b.Mention(rig.Requester, "", "deploy?")
		b.requests(1)
		b.Mention(rig.Requester, root, "after five")
		b.handled()
		resume()
		b.until(root, "waiting")
		b.Say(rig.Requester, root, "staging")
		b.Posted(root, "READ", "User answered: staging", prefix, "after five")
	})
}

func TestMessageWithFilesIsItsOwnRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-19", "CTL-47")
	b := newBench(t)
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.requests(1)
	second := b.Mention(rig.Colleague, root, "STUB_REPLY second")
	third := b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "<@" + fakeslack.BotUser + "> STUB_REPLY third", Files: []fakeslack.File{{Name: "b.txt", MIME: "text/plain", Data: []byte("x")}}})
	b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "STUB_REPLY fourth", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
	b.handled()
	b.taken(second)
	b.taken(third)
	resume()
	b.Posted(root, "fourth")
	var order []string
	for _, m := range b.Own(root) {
		words := strings.Fields(m.Text)
		order = append(order, words[len(words)-1])
	}
	if strings.Join(order, " ") != "first second third fourth" {
		t.Fatalf("answers: %v", order)
	}
}

func (b *bench) taken(mention string) {
	b.T.Helper()
	rig.Eventually(b.T, "👀 on a mention that waits", func() bool {
		m, _ := b.Slack.Message(rig.Channel, mention)
		return len(m.Reactions["eyes"]) == 1
	})
}

func TestARetryThatWaitsIsTaken(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-47")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	b.until(root, "done")
	b.model.Pause()
	b.Mention(rig.Colleague, root, "STUB_REPLY second")
	b.requests(tries + 1)
	b.taken(b.Mention(rig.Requester, root, "retry"))
}

func TestGoingOnWithoutAMention(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-1", "CMD-2", "SET-12")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY marker amber-7")
	b.Posted(root, "marker amber-7")
	b.until(root, "done")
	b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: `STUB_RECALL amber-\d`, Broadcast: true})
	b.Posted(root, "STUB_RECALL amber-7")
	b.Say(rig.Requester, root, "STUB_REPLY once more")
	b.Posted(root, "once more")
	quiet := func(what string, send func()) {
		t.Helper()
		before := len(b.model.Requests())
		send()
		b.never(what+" started a run", func() bool { return len(b.model.Requests()) != before })
	}
	quiet("a control word of a colleague", func() { b.Say(rig.Colleague, root, "retry") })
	quiet("a command without a mention", func() { b.Say(rig.Requester, root, "!help") })
	quiet("another app", func() {
		b.Slack.Send(fakeslack.Draft{User: rig.Requester, BotID: "B0E2EOTHER", Channel: rig.Channel, Thread: root, Text: "ping"})
	})
	quiet("a new message", func() { b.Say(rig.Requester, "", "good morning") })
	unknown := b.Say(rig.Colleague, "", "lunch?")
	quiet("a thread without the bot", func() { b.Say(rig.Requester, unknown, "yes") })
	if n := len(b.Slack.Ephemerals(rig.Requester)) + len(b.Slack.Ephemerals(rig.Colleague)); n != 0 {
		t.Fatalf("%d private notes", n)
	}
	_, err := b.DB.Exec(context.Background(), "update channels set auto_replies = false")
	b.Must(err)
	quiet("a reply with automatic replies off", func() { b.Say(rig.Requester, root, "and now?") })
	_, err = b.DB.Exec(context.Background(), "update channels set auto_replies = true, enabled = false")
	b.Must(err)
	quiet("a reply where the bot is off", func() { b.Say(rig.Requester, root, "and now?") })
	var accepted int
	b.Must(b.DB.QueryRow(context.Background(), "select count(*) from runs").Scan(&accepted))
	if accepted != 3 {
		t.Fatalf("%d runs, want 3", accepted)
	}
}

func TestDeletedMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-22")
	t.Run("alone in its thread", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", held)
		b.requests(1)
		b.Slack.Delete(rig.Channel, root)
		b.until(root, "done")
	})
	t.Run("works", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", "STUB_REPLY first")
		b.Posted(root, "first")
		second := b.Mention(rig.Requester, root, held)
		b.requests(2)
		b.Mention(rig.Colleague, root, "STUB_REPLY next")
		b.Slack.Delete(rig.Channel, second)
		b.Posted(root, "next")
		if state := b.state(second); state != "done" {
			t.Fatalf("the withdrawn run is %s", state)
		}
		if n := len(b.Own(root)); n != 2 {
			t.Fatalf("%d posts", n)
		}
	})
	t.Run("waits for an answer", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", "STUB_REPLY first")
		b.Posted(root, "first")
		b.model.SetScript(ask())
		second := b.Mention(rig.Requester, root, "deploy?")
		b.until(second, "waiting")
		b.Slack.Delete(rig.Channel, second)
		b.until(second, "done")
	})
	t.Run("correction", func(t *testing.T) {
		b := newBench(t)
		resume := b.model.Pause()
		root := b.Mention(rig.Requester, "", "STUB_REPLY as asked")
		b.requests(1)
		correction := b.Mention(rig.Requester, root, "no, stop that")
		b.handled()
		b.Slack.Delete(rig.Channel, correction)
		b.handled()
		resume()
		if text := b.Posted(root, "as asked").Plain(); strings.Contains(text, "arrived after I finished") {
			t.Fatalf("a deleted correction is named: %s", text)
		}
	})
}

func TestDeletedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-23", "CTL-27", "ACC-13")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.Posted(root, "first")
	second := b.Mention(rig.Colleague, root, held)
	b.requests(2)
	b.Slack.Delete(rig.Channel, root)
	b.until(second, "done")
	b.Told(rig.Colleague, "I can’t show the result here, because access to this thread changed.")
	if n := len(b.Slack.Ephemerals(rig.Requester)); n != 0 {
		t.Errorf("%d notes to who deleted the thread and has the answer", n)
	}
	b.Clock.Advance(11 * time.Second)
	b.Mention(rig.Requester, root, "STUB_REPLY third")
	b.Told(rig.Requester, "I can’t take this request right now.")
	if n, m := len(b.Own(root)), len(b.model.Requests()); n != 1 || m != 2 {
		t.Fatalf("%d posts, %d model requests", n, m)
	}
}

func TestMessageCountsOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-26")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.Posted(root, "first")
	b.until(root, "done")
	second := b.Mention(rig.Requester, root, "STUB_REPLY second")
	b.Posted(root, "second")
	b.until(second, "done")
	third := b.Say(rig.Requester, root, "STUB_REPLY third")
	b.Posted(root, "third")
	b.Slack.Redeliver()
	b.Slack.RepeatMention(rig.Channel, second)
	b.never("a message counted twice", func() bool { return len(b.model.Requests()) != 3 })
	b.Slack.Edit(rig.Channel, third, "<@"+fakeslack.BotUser+"> STUB_REPLY third")
	b.Slack.RepeatMention(rig.Channel, third)
	b.never("an edit that adds a mention started a second run", func() bool { return len(b.model.Requests()) != 3 })
	for _, ts := range []string{root, second, third} {
		if m, _ := b.Slack.Message(rig.Channel, ts); len(m.Reactions["eyes"]) != 0 {
			t.Fatalf("the repeated message corrected a run: %s", m.Text)
		}
	}
}

func TestRefusedMention(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-27")
	b := newBench(t)
	_, err := b.DB.Exec(context.Background(), "update channels set enabled = false")
	b.Must(err)
	b.Mention(rig.Requester, "", "hello")
	b.Told(rig.Requester, "I can’t take this request right now.")
	b.never("a refused mention started a run", func() bool { return len(b.model.Requests()) != 0 })
}

func TestStoppedCallsStayKnown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-29")
	for name, c := range map[string]struct {
		write func() (tool.Result, error)
		want  string
	}{
		"finished": {func() (tool.Result, error) { return tool.Result{Text: "issue 42 created"}, nil }, "issue 42 created"},
		"secret":   {func() (tool.Result, error) { return tool.Result{Text: "token glpat-" + strings.Repeat("x", 20)}, nil }, `token \[redacted\]`},
		"cut off":  {func() (tool.Result, error) { return tool.Result{}, io.ErrUnexpectedEOF }, "unknown whether this took effect"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			started, canceled := make(chan struct{}), make(chan struct{})
			b := newBench(t, lookup(), tool.New(tool.Spec{Name: "create", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
				close(started)
				<-canceled
				time.Sleep(200 * time.Millisecond)
				return c.write()
			}))
			b.model.SetScript(inTurn(&fakemodel.Reply{
				Content:    append(fakemodel.Tool("create", struct{}{}).Content, fakemodel.Tool("lookup", struct{}{}).Content...),
				StopReason: "tool_use",
			}))
			end := sync.OnceFunc(func() { close(canceled) })
			t.Cleanup(end)
			root := b.Mention(rig.Requester, "", "create the issue")
			<-started
			b.Say(rig.Requester, root, "cancel")
			rig.Eventually(t, "the end of the run", func() bool { return b.Count("select count(*) from runs where outcome = 'canceled'") == 1 })
			b.Interrupted(root)
			end()
			b.Posted(root, "Stopped.")
			never := "There is no result: the run ended before this call did"
			b.Mention(rig.Requester, root, "STUB_RECALL ("+c.want+"|"+never+")")
			b.Posted(root, "STUB_RECALL "+strings.ReplaceAll(c.want, `\`, "")+"; "+never)
		})
	}
}

func TestOnlyWhatConcernsTheBotIsKept(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-32")
	b := newBench(t)
	other := b.Say(rig.Colleague, "", "private talk")
	b.Say(rig.Requester, other, "private talk")
	root := b.Mention(rig.Requester, "", "STUB_REPLY fine")
	b.Posted(root, "fine")
	b.Say(rig.Colleague, root, "private talk")
	b.handled()
	var kept, texts int
	b.Must(b.DB.QueryRow(context.Background(), "select count(*), count(*) filter (where payload::text like '%private talk%' or payload::text like '%STUB%') from slack_events").Scan(&kept, &texts))
	if kept != 2 || texts != 0 {
		t.Fatalf("%d events are stored, %d with their text; want the mention and the reply below it, without text", kept, texts)
	}
}
