package bot_test

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const held = "STUB_HOLD 60\nSTUB_REPLY held"

func TestWordsThatControl(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-1")
	for _, words := range []string{"cancel", "Cancel!", "`cancel`", "<@" + fakeslack.BotUser + "> cancel", "cancel <@" + fakeslack.BotUser + "|lumi>.", "cancel *Sent using* <@U0E2EAPP01|App>"} {
		t.Run(words, func(t *testing.T) {
			b := newBench(t)
			root := b.Mention(rig.Requester, "", held)
			b.requests(1)
			b.Say(rig.Requester, root, words)
			b.Posted(root, "Stopped.")
			b.Mention(rig.Requester, root, "STUB_REPLY served")
			b.Posted(root, "served")
			if n := len(b.model.Requests()); n != 2 {
				t.Fatalf("%d model requests, want one for each of the two real requests", n)
			}
			for _, m := range b.Own(root) {
				if strings.Contains(m.Plain(), "held") {
					t.Fatalf("the canceled answer was posted: %s", m.Plain())
				}
			}
		})
	}
	t.Run("through an app, the word again in a block", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", held)
		b.requests(1)
		b.throughApp(root, "cancel", "")
		b.Posted(root, "Stopped.")
		b.never("the word reached the model", func() bool { return len(b.model.Requests()) != 1 })
	})
	t.Run("more than the word through an app", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", "status")
		b.Posted(root, "STUB_OK")
		for i, c := range []struct{ words, attachments, want string }{
			{"cancel the second point", "", "cancel the second point"},
			{"cancel", `[{"is_share":true,"author_name":"A colleague","text":"The build is red"}]`, "The build is red"},
		} {
			source := b.throughApp(root, "<@"+fakeslack.BotUser+"> "+c.words, c.attachments)
			if got := b.requests(i + 2)[i+1].AllText(); !strings.Contains(got, c.want) {
				t.Fatalf("the model read %s", got)
			}
			b.until(source, "done")
		}
	})
	t.Run("ordinary words elsewhere", func(t *testing.T) {
		b := newBench(t)
		root := b.Mention(rig.Requester, "", "status")
		b.Posted(root, "STUB_OK")
		b.Say(rig.Requester, root, "Please cancel my newsletter")
		b.requests(2)
		b.Posted(root, "STUB_OK")
		if n := len(b.Slack.Ephemerals(rig.Requester)); n != 0 {
			t.Fatalf("%d private notes for ordinary messages", n)
		}
	})
}

func (b *bench) throughApp(thread, words, attachments string) string {
	block := `[{"type":"section","text":{"type":"mrkdwn","text":"` + words + `"}}]`
	return b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: thread, Text: words + " *Sent using* <@U0E2EAPP01|App>", Blocks: json.RawMessage(block), Attachments: json.RawMessage(attachments)})
}

func TestCancelEndsALookup(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2")
	started := make(chan struct{})
	b := newBench(t, tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(ctx context.Context, _ tool.Request, _ struct{}) (tool.Result, error) {
		close(started)
		<-ctx.Done()
		return tool.Result{}, ctx.Err()
	}))
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Tool("lookup", struct{}{}) })
	root := b.Mention(rig.Requester, "", "go")
	<-started
	b.Say(rig.Requester, root, "cancel")
	b.Posted(root, "Stopped.")
}

func TestCancelEndsTheOwnRequestFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2", "CTL-19")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	second := b.Mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.Mention(rig.Colleague, root, "cancel")
	b.Told(rig.Colleague, "Stopped.")
	b.never("the request of somebody else was stopped", func() bool { return b.state(root) != "working" || b.state(second) != "done" })
	b.Mention(rig.Colleague, root, "cancel")
	b.Posted(root, "Stopped.")
	b.until(root, "done")
	if n := len(b.Own(root)); n != 1 {
		t.Fatalf("%d posts, want one for the request the bot worked on", n)
	}
	if n := len(b.model.Requests()); n != 1 {
		t.Fatalf("%d model requests: the canceled request still ran", n)
	}
}

func TestStopEndsEverything(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-3", "CTL-44")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	second := b.Mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.Say(rig.Colleague, root, "stop")
	b.Posted(root, "Stopped by <@"+rig.Colleague+">.")
	b.until(second, "done")
	b.until(root, "done")
	if n := len(b.Own(root)); n != 1 {
		t.Fatalf("%d posts, want one for everything that was stopped", n)
	}
	if n := len(b.model.Requests()); n != 1 {
		t.Fatalf("%d model requests: a stopped request still ran", n)
	}
	b.Say(rig.Colleague, root, "stop")
	b.Mention(rig.Requester, root, "stop")
	b.Told(rig.Requester, "There’s nothing here to stop.")
	b.handled()
	if n := len(b.Own(root)); n != 1 {
		t.Errorf("%d posts: the thread reads that nothing was stopped", n)
	}
}

func TestStatusIsPrivate(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-4")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	b.Mention(rig.Colleague, root, "status")
	b.Told(rig.Colleague, "I’m still working in this thread, at step 1.")
	b.Say(rig.Requester, root, "cancel")
	b.until(root, "done")
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "I’m not working in this thread right now.")
	asked := b.Mention(rig.Requester, root, "STUB_ASK Which one?")
	b.until(asked, "waiting")
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "A question is waiting in this thread.")
	b.Say(rig.Requester, root, "stop")
	b.until(asked, "done")
	cut := b.Mention(rig.Requester, root, "STUB_LENGTH")
	b.until(cut, "done")
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "The last request in this thread stopped without an answer.")
	if n := len(b.Own(root)); n != 4 {
		t.Fatalf("%d public posts; the status belongs only to who asked for it", n)
	}
}

func TestWhoMayControl(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-5")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	b.Say(rig.Colleague, root, "cancel")
	b.Say(rig.Colleague, root, "status")
	b.Mention(rig.Outsider, root, "cancel")
	b.Say(rig.Outsider, root, "stop")
	b.never("somebody without the right stopped the run", func() bool { return b.state(root) != "working" })
	if n := len(b.Slack.Ephemerals(rig.Colleague)); n != 0 {
		t.Fatal("an unmentioned word of a colleague got a note")
	}
	second := b.Mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.Slack.Delete(rig.Channel, second)
	b.until(second, "done")
	b.Say(rig.Colleague, root, "cancel")
	b.never("the word of the last requester ended somebody else's run without a mention", func() bool { return b.state(root) != "working" })
	b.Mention(rig.Colleague, root, "cancel")
	b.Posted(root, "Stopped.")
	b.until(root, "done")
	again := b.Mention(rig.Requester, root, held)
	b.requests(2)
	b.Say(rig.Colleague, root, "stop")
	b.Posted(root, "Stopped by <@"+rig.Colleague+">.")
	b.until(again, "done")
}

func TestNobodyElsesWordCountsWithoutConfirmation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-30")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	asked := b.unconfirmed()
	b.Mention(rig.Colleague, root, "cancel")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if b.state(root) != "working" {
		t.Fatal("stopped before Slack confirmed who may use the bot")
	}
	b.Slack.SetFault(nil)
	b.Posted(root, "Stopped.")
}

const tries = 3

func TestTryAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-6")
	for name, press := range map[string]func(b *bench, root string, m fakeslack.Message){
		"button":    func(b *bench, _ string, m fakeslack.Message) { b.Press(rig.Requester, m, "Try again") },
		"continue":  func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Requester, root, "continue") },
		"retry":     func(b *bench, root string, _ fakeslack.Message) { b.Mention(rig.Requester, root, "retry") },
		"try again": func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Requester, root, "Try again.") },
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
				if len(b.model.Requests()) <= tries {
					return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "CUT"}}, StopReason: "max_tokens"}
				}
				return fakemodel.Text("second try")
			})
			root := b.Mention(rig.Requester, "", "count the orders")
			notice := b.Posted(root, "Press Try again or reply `continue`")
			b.until(root, "done")
			b.Slack.Edit(rig.Channel, root, "<@"+fakeslack.BotUser+"> something else")
			press(b, root, notice)
			b.Posted(root, "second try")
			b.Press(rig.Requester, notice, "Try again")
			b.Told(rig.Requester, "There’s nothing here to try again.")
			b.handled()
			requests := b.model.Requests()
			if len(requests) != tries+1 {
				t.Fatalf("%d model requests, want those of the first run and one retry", len(requests))
			}
			last := requests[tries].Blocks(len(requests[tries].Messages) - 1)
			if text := last[len(last)-1].Text; !rig.Has(text, "Retry the stopped request as a fresh run.", "count the orders", "Requester: <@"+rig.Requester+">") {
				t.Fatalf("the retry asks: %s", text)
			}
		})
	}
}

func TestOnlyTheRequesterTriesAgainOrDrops(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-7")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	notice := b.Posted(root, "Press Try again")
	b.until(root, "done")
	b.Press(rig.Colleague, notice, "Try again")
	b.Told(rig.Colleague, "Only the person who asked can try this again.")
	b.Mention(rig.Colleague, root, "cancel")
	b.Told(rig.Colleague, "Only the person who asked can cancel this.")
	b.never("a colleague ran the request again", func() bool { return len(b.model.Requests()) != tries })
	b.Press(rig.Requester, notice, "Try again")
	b.requests(tries + 1)
}

func (b *bench) unconfirmed() *atomic.Int32 {
	b.Clock.Advance(2 * time.Minute)
	var asked atomic.Int32
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			asked.Add(1)
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	return &asked
}

func (b *bench) stoppedAlert() (root string, notice fakeslack.Message) {
	b.T.Helper()
	b.answersNewMessages("")
	b.trust(alerts, "B0E2EOTHER")
	root = b.app(alerts, "", "STUB_LENGTH")
	notice = b.Posted(root, "Press Try again or reply `continue`")
	b.until(root, "done")
	return root, notice
}

func TestAnybodyTriesTheRequestOfABotAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-46")
	for name, try := range map[string]func(b *bench, root string, m fakeslack.Message){
		"button":   func(b *bench, _ string, m fakeslack.Message) { b.Press(rig.Colleague, m, "Try again") },
		"continue": func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "continue") },
		"mention":  func(b *bench, root string, _ fakeslack.Message) { b.Mention(rig.Colleague, root, "retry") },
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, change(func() {}))
			root, notice := b.stoppedAlert()
			b.app("B0E2EOTHER", root, "continue")
			b.never("another bot tried it again", func() bool { return len(b.model.Requests()) != tries })
			try(b, root, notice)
			last := b.requests(tries + 1)[tries]
			if !rig.Has(last.AllText(), "Retry the stopped request as a fresh run.") || last.HasTool("change") || last.HasTool("ask_user") {
				t.Fatalf("the second try asks: %s", last.AllText())
			}
			b.handled()
			got := b.startedBy(root)
			if len(got) != 2 || got[1].User != alerts || got[1].Kind != run.Alert {
				t.Fatalf("the runs of the alert: %+v", got)
			}
		})
	}
}

func TestAnybodyDropsTheRequestOfABot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-46")
	b := newBench(t)
	root, notice := b.stoppedAlert()
	b.app("B0E2EOTHER", root, "cancel")
	b.Say(rig.Colleague, root, "What now?")
	b.Told(rig.Colleague, "Mention me to continue: at this point I act in this thread only on messages that mention me.")
	b.Say(rig.Colleague, root, "cancel")
	b.Told(rig.Colleague, "Stopped.")
	b.Press(rig.Requester, notice, "Try again")
	b.Told(rig.Requester, "There’s nothing here to try again.")
}

func TestATypedWordCountsOnceSlackKnowsItsSender(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-30", "CTL-46")
	b := newBench(t)
	root, _ := b.stoppedAlert()
	b.Say("U0E2EP0009", root, "continue")
	b.handled()
	b.never("somebody outside of the channel tried it again", func() bool { return len(b.model.Requests()) != tries })
	asked := b.unconfirmed()
	b.Say(rig.Colleague, root, "continue")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if n := len(b.model.Requests()); n != tries {
		t.Fatalf("%d model requests before Slack confirmed who may use the bot", n)
	}
	b.Slack.SetFault(nil)
	b.requests(tries + 1)
}

func TestAnOwnRequestVouchesForNobody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-46")
	b := newBench(t)
	root, _ := b.stoppedAlert()
	b.until(b.Mention(rig.Colleague, root, held), "working")
	asked := b.unconfirmed()
	b.Say(rig.Colleague, root, "continue")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if len(b.startedBy(root)) > 1 {
		t.Fatal("the alert ran again before Slack confirmed who may use the bot")
	}
	b.Slack.SetFault(nil)
	rig.Eventually(t, "another try of the alert", func() bool { return len(b.startedBy(root)) == 2 })
}

func TestAnAlertDoesNotHoldUpTheOwnRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2", "CTL-4")
	b := newBench(t)
	root, _ := b.stoppedAlert()
	own := b.Mention(rig.Colleague, root, held)
	b.until(own, "working")
	b.unconfirmed()
	b.Say(rig.Colleague, root, "status")
	b.Told(rig.Colleague, "I’m still working in this thread")
	b.Say(rig.Colleague, root, "cancel")
	rig.Eventually(t, "the end of the own request", func() bool { return b.state(own) != "working" })
}

func TestControlsAfterTheRequestOfAColleague(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-5", "CTL-6", "CTL-7")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	b.until(root, "done")
	second := b.Mention(rig.Colleague, root, "STUB_LENGTH")
	b.until(second, "done")
	b.Say(rig.Requester, root, "continue")
	b.requests(2*tries + 1)
	rig.Eventually(t, "the end of the second try", func() bool { return len(b.Own(root)) == 3 })
	b.Say(rig.Colleague, root, "cancel")
	b.Told(rig.Colleague, "Stopped.")
	b.handled()
	b.Say(rig.Requester, root, "retry")
	b.requests(3*tries + 1)
	var users int
	b.Must(b.DB.QueryRow(context.Background(), "select count(*) from runs where event_key like 'retry:%' and user_id = $1", rig.Requester).Scan(&users))
	if users != 2 || len(b.Slack.Ephemerals(rig.Requester)) != 0 {
		t.Fatalf("%d requests of the requester ran again, want 2; notes: %v", users, b.Slack.Ephemerals(rig.Requester))
	}
}

func TestADeletionCountsBeforeItsTurn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-14")
	var calls atomic.Int32
	b := newBench(t, tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		calls.Add(1)
		return tool.Result{Text: "found"}, nil
	}))
	b.model.SetScript(inTurn(fakemodel.Tool("lookup", struct{}{})))
	resume, release := b.model.Pause(), make(chan struct{})
	root := b.Mention(rig.Requester, "", "look")
	b.requests(1)
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			return &fakeslack.Fault{Hold: release}
		}
		return nil
	})
	asked := len(b.Slack.Calls("conversations.members"))
	b.Mention(rig.Colleague, root, "status")
	rig.Eventually(t, "a message whose handling holds up the thread", func() bool { return len(b.Slack.Calls("conversations.members")) > asked })
	b.Slack.Delete(rig.Channel, root)
	rig.Eventually(t, "the report of the deletion", func() bool { return b.Slack.Unacknowledged() == 0 })
	resume()
	b.until(root, "done")
	if n := calls.Load(); n != 0 {
		t.Errorf("%d calls for a request that was deleted", n)
	}
	close(release)
	b.handled()
}

func TestDroppedRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-7")
	for name, drop := range map[string]func(b *bench, root, cut string){
		"cancel":   func(b *bench, root, _ string) { b.Say(rig.Requester, root, "cancel") },
		"stop":     func(b *bench, root, _ string) { b.Say(rig.Colleague, root, "stop") },
		"deletion": func(b *bench, _, cut string) { b.Slack.Delete(rig.Channel, cut) },
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			root := b.Mention(rig.Requester, "", "STUB_REPLY fine")
			b.Posted(root, "fine")
			cut := b.Mention(rig.Requester, root, "STUB_LENGTH")
			notice := b.Posted(root, "Press Try again")
			b.until(cut, "done")
			drop(b, root, cut)
			b.handled()
			b.Press(rig.Requester, notice, "Try again")
			b.Told(rig.Requester, "There’s nothing here to try again.")
		})
	}
}

func TestAfterARunWithoutAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-8")
	b := newBench(t, tool.New(tool.Spec{Name: "change", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "changed"}, nil
	}))
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	b.Posted(root, "output limit")
	b.until(root, "done")
	b.Say(rig.Requester, root, "Please do that again for me.")
	b.Told(rig.Requester, "Mention me to continue: at this point I act in this thread only on messages that mention me.")
	b.Mention(rig.Requester, root, "STUB_SYSTEM (stopped without a final answer|output limit|This turn is read-only)")
	b.Posted(root, "STUB_SYSTEM stopped without a final answer; output limit; This turn is read-only")
	b.Mention(rig.Requester, root, "STUB_SYSTEM (stopped without a final answer|This turn is read-only)")
	b.Posted(root, "STUB_NONE")
	requests := b.model.Requests()
	if len(requests) != tries+2 {
		t.Fatalf("%d model requests", len(requests))
	}
	for i, want := range map[int]bool{0: true, tries: false, tries + 1: true} {
		if requests[i].HasTool("change") != want {
			t.Fatalf("request %d offers the changing tool: %v, want %v", i, !want, want)
		}
	}
	b.Say(rig.Requester, root, "continue")
	rig.Eventually(t, "the retry of the older request", func() bool { return len(b.model.Requests()) > tries+2 })
}

func TestKindsOfRuns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-6")
	b := newBench(t)
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	b.requests(1)
	_, err := b.DB.Exec(context.Background(), "update runs set kind = 'unknown'")
	b.Must(err)
	b.stop()
	resume()
	b.start(run.Standard)
	if text := b.Posted(root, "output limit").Plain(); strings.Contains(text, "Try again") {
		t.Fatalf("a run of a kind that cannot be tried again offers it: %s", text)
	}
	if b.requests(2)[1].HasTool("ask_user") {
		t.Fatal("a run of a kind that waits for nobody can ask")
	}
}

func change(do func()) tool.Tool {
	return tool.New(tool.Spec{Name: "change", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		do()
		return tool.Result{Text: "changed"}, nil
	})
}

func TestRepeatedReadOnlyTurnStaysReadOnly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-8")
	b := newBench(t, change(func() {}))
	root := b.Mention(rig.Requester, "", "STUB_LENGTH")
	b.until(root, "done")
	second := b.Mention(rig.Colleague, root, "STUB_LENGTH")
	b.until(second, "done")
	b.Press(rig.Colleague, b.Own(root)[1], "Try again")
	requests := b.requests(2*tries + 1)
	if requests[tries].HasTool("change") || requests[2*tries].HasTool("change") {
		t.Fatal("trying again gave a read-only request tools that change something")
	}
	b.handled()
	rig.Eventually(t, "the end of the second try", func() bool { return len(b.Own(root)) == 3 })
	b.Press(rig.Requester, b.Own(root)[0], "Try again")
	if !b.requests(3*tries + 1)[3*tries].HasTool("change") {
		t.Fatal("the first request lost its tools")
	}
}

func TestStatusWhileAChangeIsFinished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2", "CTL-4")
	begun, finish := make(chan struct{}), make(chan struct{})
	b := newBench(t, change(func() {
		close(begun)
		<-finish
	}))
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Tool("change", struct{}{}) })
	root := b.Mention(rig.Requester, "", "go")
	<-begun
	b.Say(rig.Requester, root, "cancel")
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "I’m stopping. If I had begun a change, I finish it first.")
	if n := len(b.Own(root)); n != 0 {
		t.Fatal("the thread says that the run stopped while its change is under way")
	}
	close(finish)
	b.Posted(root, "Stopped.")
}

func TestAnswerThatSlackDoesNotTake(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-39")
	for words, heard := range map[string]func(b *bench, root string){
		"cancel": func(b *bench, root string) {
			b.Told(rig.Requester, "Stopped.")
			b.Posted(root, "next")
		},
		"stop": func(b *bench, root string) { b.Posted(root, "Stopped by <@"+rig.Requester+">.") },
	} {
		t.Run(words, func(t *testing.T) {
			b := newBench(t)
			var refused atomic.Int32
			b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if method == "chat.postMessage" && strings.Contains(p.Get("text"), "refused") {
					refused.Add(1)
					return &fakeslack.Fault{Error: "invalid_blocks"}
				}
				return nil
			})
			root := b.Mention(rig.Requester, "", "STUB_REPLY refused")
			rig.Eventually(t, "a second try", func() bool { return refused.Load() > 1 })
			b.Mention(rig.Colleague, root, "STUB_REPLY next")
			b.Mention(rig.Requester, root, "status")
			b.Told(rig.Requester, "My answer is ready. Slack has not taken it yet")
			b.Say(rig.Requester, root, words)
			heard(b, root)
			b.until(root, "done")
		})
	}
}

func TestNobodyElsesQuestionEndsWithoutConfirmation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-30")
	b := newBench(t)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	asked := b.unconfirmed()
	b.Mention(rig.Colleague, root, "something else")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if state := b.state(root); state != "waiting" {
		t.Fatalf("the question of somebody else is %s before Slack confirmed who may use the bot", state)
	}
}

func TestMessageThatKeepsFailingIsGivenUp(t *testing.T) {
	spec.Covers(t, "CTL-38")
	t.Parallel()
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.Posted(root, "first")
	b.until(root, "done")
	_, err := b.DB.Exec(context.Background(), `create function refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic'; end $$;
		create trigger refuse before insert on runs for each row when (new.request like '%broken%') execute function refuse()`)
	b.Must(err)
	b.Mention(rig.Requester, root, "broken")
	b.Mention(rig.Requester, root, "STUB_REPLY second")
	b.Posted(root, "second")
	b.Told(rig.Requester, "I can’t take this request right now.")
}

func TestRefusingDatabaseIsNotHammered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-38")
	b := newBench(t)
	change := func(sql string) {
		_, err := b.DB.Exec(context.Background(), sql)
		b.Must(err)
	}
	refused := func(failure string) (root string) {
		began := time.Now()
		root = b.Mention(rig.Requester, "", "STUB_REPLY fine")
		rig.Eventually(t, "the first failure", func() bool { return strings.Contains(b.Logged(), failure) })
		time.Sleep(300 * time.Millisecond)
		if n, took := strings.Count(b.Logged(), failure), time.Since(began); n > 1+int(took/time.Second) {
			t.Fatalf("%d times %q within %s", n, failure, took)
		}
		return root
	}
	change(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic'; end $$;
		create trigger refuse before update on slack_events for each row execute function refuse()`)
	root := refused("slack event failed")
	change("drop trigger refuse on slack_events")
	b.Posted(root, "fine")
	b.handled()
	change(`alter table slack_events alter attempts set default 4;
		create trigger refuse before insert on runs for each row execute function refuse();
		create trigger refuse before insert on slack_events for each row when (new.id like 'out:%') execute function refuse()`)
	refused("slack event not closed")
}

func TestAPrivateNoteIsNotLost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-40")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY first")
	b.Posted(root, "first")
	b.until(root, "done")
	var tried atomic.Int32
	answers := func(fault fakeslack.Fault) {
		b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method != "chat.postEphemeral" {
				return nil
			}
			tried.Add(1)
			return &fault
		})
	}
	answers(fakeslack.Fault{RetryAfter: 60})
	b.Mention(rig.Requester, root, "status")
	rig.Eventually(t, "the refused note", func() bool {
		return tried.Load() > 0 && b.Count("select count(*) from effects where key like 'reply:%'") == 0
	})
	b.stop()
	answers(fakeslack.Fault{Status: 503, AfterEffect: true})
	b.start(run.Standard)
	b.Told(rig.Requester, "I’m not working in this thread right now.")
	b.handled()
	if n := len(b.Slack.Ephemerals(rig.Requester)); n != 1 {
		t.Fatalf("the note was sent %d times", n)
	}
}

func TestAPrivateNoteThatSlackPutsOffDuringAStopIsNotLost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-49")
	b := newBench(t)
	b.stop()
	watching, stopping := make(chan struct{}), make(chan struct{})
	b.add = func(all *bot.Bot) {
		all.OnCommand(bot.Command{Name: "watch", Do: func(ctx context.Context, _ bot.Call) (bot.Work, error) {
			close(watching)
			<-ctx.Done()
			close(stopping)
			return nil, ctx.Err()
		}})
	}
	b.start(run.Standard)
	b.Mention(rig.Requester, "", "!watch")
	<-watching
	answer := make(chan struct{})
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postEphemeral" {
			return &fakeslack.Fault{RetryAfter: 1, Hold: answer}
		}
		return nil
	})
	b.Mention(rig.Requester, "", "!config")
	rig.Eventually(t, "a note that Slack has not answered yet", func() bool { return len(b.Slack.Calls("chat.postEphemeral")) > 0 })
	stopped := make(chan struct{})
	go func() {
		b.stop()
		close(stopped)
	}()
	<-stopping
	close(answer)
	<-stopped
	if n := b.Count("select count(*) from effects where key like 'reply:%'"); n != 0 {
		t.Fatal("a note that Slack put off counts as sent")
	}
	b.Slack.SetFault(nil)
	b.Clock.Advance(time.Minute)
	b.add = func(all *bot.Bot) {
		all.OnCommand(bot.Command{Name: "watch", Do: func(context.Context, bot.Call) (bot.Work, error) {
			return func(context.Context, pgx.Tx) (bot.Then, error) { return bot.Then{}, nil }, nil
		}})
	}
	b.start(run.Standard)
	b.Told(rig.Requester, "I answer mentions")
	b.handled()
	if n := len(b.Slack.Ephemerals(rig.Requester)); n != 1 {
		t.Errorf("the note was sent %d times", n)
	}
}
