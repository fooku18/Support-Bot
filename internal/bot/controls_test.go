package bot_test

import (
	"context"
	"log/slog"
	"net/url"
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

const held = "STUB_HOLD 60\nSTUB_REPLY held"

func TestWordsThatControl(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-1")
	for _, words := range []string{"cancel", "Cancel!", "`cancel`", "<@" + fakeslack.BotUser + "> cancel", "cancel <@" + fakeslack.BotUser + "|lumi>.", "cancel *Sent using* <@U0E2EAPP01|App>"} {
		t.Run(words, func(t *testing.T) {
			b := newBench(t)
			root := b.mention(rig.Requester, "", held)
			b.requests(1)
			b.say(rig.Requester, root, words)
			b.posted(root, "Stopped.")
			b.mention(rig.Requester, root, "STUB_REPLY served")
			b.posted(root, "served")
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
	t.Run("ordinary words elsewhere", func(t *testing.T) {
		b := newBench(t)
		root := b.mention(rig.Requester, "", "status")
		b.posted(root, "STUB_OK")
		b.say(rig.Requester, root, "Please cancel my newsletter")
		b.requests(2)
		b.posted(root, "STUB_OK")
		if n := len(b.Slack.Ephemerals(rig.Requester)); n != 0 {
			t.Fatalf("%d private notes for ordinary messages", n)
		}
	})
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
	root := b.mention(rig.Requester, "", "go")
	<-started
	b.say(rig.Requester, root, "cancel")
	b.posted(root, "Stopped.")
}

func TestCancelEndsTheOwnRequestFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2", "CTL-19")
	b := newBench(t)
	root := b.mention(rig.Requester, "", held)
	b.requests(1)
	second := b.mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.mention(rig.Colleague, root, "cancel")
	b.told(rig.Colleague, "Stopped.")
	b.never("the request of somebody else was stopped", func() bool { return b.state(root) != "working" || b.state(second) != "done" })
	b.mention(rig.Colleague, root, "cancel")
	b.posted(root, "Stopped.")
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
	root := b.mention(rig.Requester, "", held)
	b.requests(1)
	second := b.mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.say(rig.Colleague, root, "stop")
	b.posted(root, "Stopped by <@"+rig.Colleague+">.")
	b.until(second, "done")
	b.until(root, "done")
	if n := len(b.Own(root)); n != 1 {
		t.Fatalf("%d posts, want one for everything that was stopped", n)
	}
	if n := len(b.model.Requests()); n != 1 {
		t.Fatalf("%d model requests: a stopped request still ran", n)
	}
	b.say(rig.Colleague, root, "stop")
	b.mention(rig.Requester, root, "stop")
	b.told(rig.Requester, "There’s nothing here to stop.")
	b.handled()
	if n := len(b.Own(root)); n != 1 {
		t.Errorf("%d posts: the thread reads that nothing was stopped", n)
	}
}

func TestStatusIsPrivate(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-4")
	b := newBench(t)
	root := b.mention(rig.Requester, "", held)
	b.requests(1)
	b.mention(rig.Colleague, root, "status")
	b.told(rig.Colleague, "I’m still working in this thread, at step 1.")
	b.say(rig.Requester, root, "cancel")
	b.until(root, "done")
	b.say(rig.Requester, root, "status")
	b.told(rig.Requester, "I’m not working in this thread right now.")
	asked := b.mention(rig.Requester, root, "STUB_ASK Which one?")
	b.until(asked, "waiting")
	b.say(rig.Requester, root, "status")
	b.told(rig.Requester, "A question is waiting in this thread.")
	b.say(rig.Requester, root, "stop")
	b.until(asked, "done")
	cut := b.mention(rig.Requester, root, "STUB_LENGTH")
	b.until(cut, "done")
	b.say(rig.Requester, root, "status")
	b.told(rig.Requester, "The last request in this thread stopped without an answer.")
	if n := len(b.Own(root)); n != 4 {
		t.Fatalf("%d public posts; the status belongs only to who asked for it", n)
	}
}

func TestWhoMayControl(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-5")
	b := newBench(t)
	root := b.mention(rig.Requester, "", held)
	b.requests(1)
	b.say(rig.Colleague, root, "cancel")
	b.say(rig.Colleague, root, "status")
	b.mention(rig.Outsider, root, "cancel")
	b.say(rig.Outsider, root, "stop")
	b.never("somebody without the right stopped the run", func() bool { return b.state(root) != "working" })
	if n := len(b.Slack.Ephemerals(rig.Colleague)); n != 0 {
		t.Fatal("an unmentioned word of a colleague got a note")
	}
	second := b.mention(rig.Colleague, root, held)
	b.until(second, "queued")
	b.Slack.Delete(rig.Channel, second)
	b.until(second, "done")
	b.say(rig.Colleague, root, "cancel")
	b.never("the word of the last requester ended somebody else's run without a mention", func() bool { return b.state(root) != "working" })
	b.mention(rig.Colleague, root, "cancel")
	b.posted(root, "Stopped.")
	b.until(root, "done")
	again := b.mention(rig.Requester, root, held)
	b.requests(2)
	b.say(rig.Colleague, root, "stop")
	b.posted(root, "Stopped by <@"+rig.Colleague+">.")
	b.until(again, "done")
}

func TestNobodyElsesWordCountsWithoutConfirmation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-30")
	b := newBench(t)
	root := b.mention(rig.Requester, "", held)
	b.requests(1)
	b.Clock.Advance(2 * time.Minute)
	var asked atomic.Int32
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			asked.Add(1)
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	b.mention(rig.Colleague, root, "cancel")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if b.state(root) != "working" {
		t.Fatal("stopped before Slack confirmed who may use the bot")
	}
	b.Slack.SetFault(nil)
	b.posted(root, "Stopped.")
}

const tries = 3

func TestTryAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-6")
	for name, press := range map[string]func(b *bench, root string, m fakeslack.Message){
		"button":    func(b *bench, _ string, m fakeslack.Message) { b.press(rig.Requester, m, "Try again") },
		"continue":  func(b *bench, root string, _ fakeslack.Message) { b.say(rig.Requester, root, "continue") },
		"retry":     func(b *bench, root string, _ fakeslack.Message) { b.mention(rig.Requester, root, "retry") },
		"try again": func(b *bench, root string, _ fakeslack.Message) { b.say(rig.Requester, root, "Try again.") },
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
				if len(b.model.Requests()) <= tries {
					return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "CUT"}}, StopReason: "max_tokens"}
				}
				return fakemodel.Text("second try")
			})
			root := b.mention(rig.Requester, "", "count the orders")
			notice := b.posted(root, "Press Try again or reply `continue`")
			b.until(root, "done")
			b.Slack.Edit(rig.Channel, root, "<@"+fakeslack.BotUser+"> something else")
			press(b, root, notice)
			b.posted(root, "second try")
			b.press(rig.Requester, notice, "Try again")
			b.told(rig.Requester, "There’s nothing here to try again.")
			b.handled()
			requests := b.model.Requests()
			if len(requests) != tries+1 {
				t.Fatalf("%d model requests, want those of the first run and one retry", len(requests))
			}
			last := requests[tries].Blocks(len(requests[tries].Messages) - 1)
			if text := last[len(last)-1].Text; !all(text, []string{"Retry the stopped request as a fresh run.", "count the orders", "Requester: <@" + rig.Requester + ">"}) {
				t.Fatalf("the retry asks: %s", text)
			}
		})
	}
}

func TestOnlyTheRequesterTriesAgainOrDrops(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-7")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_LENGTH")
	notice := b.posted(root, "Press Try again")
	b.until(root, "done")
	b.press(rig.Colleague, notice, "Try again")
	b.told(rig.Colleague, "Only the person who asked can try this again.")
	b.mention(rig.Colleague, root, "cancel")
	b.told(rig.Colleague, "Only the person who asked can cancel this.")
	b.never("a colleague ran the request again", func() bool { return len(b.model.Requests()) != tries })
	b.press(rig.Requester, notice, "Try again")
	b.requests(tries + 1)
}

func TestControlsAfterTheRequestOfAColleague(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-5", "CTL-6", "CTL-7")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_LENGTH")
	b.until(root, "done")
	second := b.mention(rig.Colleague, root, "STUB_LENGTH")
	b.until(second, "done")
	b.say(rig.Requester, root, "continue")
	b.requests(2*tries + 1)
	rig.Eventually(t, "the end of the second try", func() bool { return len(b.Own(root)) == 3 })
	b.say(rig.Colleague, root, "cancel")
	b.told(rig.Colleague, "Stopped.")
	b.handled()
	b.say(rig.Requester, root, "retry")
	b.requests(3*tries + 1)
	var users int
	b.Must(b.DB.QueryRow(context.Background(), "select count(*) from runs where event_key like 'retry:%' and user_id = $1", rig.Requester).Scan(&users))
	if users != 2 || len(b.Slack.Ephemerals(rig.Requester)) != 0 {
		t.Fatalf("%d requests of the requester ran again, want 2; notes: %v", users, b.Slack.Ephemerals(rig.Requester))
	}
}

func TestDroppedRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-7")
	for name, drop := range map[string]func(b *bench, root, cut string){
		"cancel":   func(b *bench, root, _ string) { b.say(rig.Requester, root, "cancel") },
		"stop":     func(b *bench, root, _ string) { b.say(rig.Colleague, root, "stop") },
		"deletion": func(b *bench, _, cut string) { b.Slack.Delete(rig.Channel, cut) },
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			root := b.mention(rig.Requester, "", "STUB_REPLY fine")
			b.posted(root, "fine")
			cut := b.mention(rig.Requester, root, "STUB_LENGTH")
			notice := b.posted(root, "Press Try again")
			b.until(cut, "done")
			drop(b, root, cut)
			b.handled()
			b.press(rig.Requester, notice, "Try again")
			b.told(rig.Requester, "There’s nothing here to try again.")
		})
	}
}

func (b *bench) press(user string, m fakeslack.Message, label string) {
	b.T.Helper()
	for _, button := range m.Buttons() {
		if button.Text == label {
			b.Slack.Click(user, m.Channel, m.TS, button)
			return
		}
	}
	b.T.Fatalf("no button %q in %s", label, m.Blocks)
}

func TestAfterARunWithoutAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-8")
	b := newBench(t, tool.New(tool.Spec{Name: "change", Input: schema.Object(), Writes: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "changed"}, nil
	}))
	root := b.mention(rig.Requester, "", "STUB_LENGTH")
	b.posted(root, "output limit")
	b.until(root, "done")
	b.say(rig.Requester, root, "Please do that again for me.")
	b.told(rig.Requester, "Mention me to continue: at this point I act in this thread only on messages that mention me.")
	b.mention(rig.Requester, root, "STUB_SYSTEM (stopped without a final answer|output limit|This turn is read-only)")
	b.posted(root, "STUB_SYSTEM stopped without a final answer; output limit; This turn is read-only")
	b.mention(rig.Requester, root, "STUB_SYSTEM (stopped without a final answer|This turn is read-only)")
	b.posted(root, "STUB_NONE")
	requests := b.model.Requests()
	if len(requests) != tries+2 {
		t.Fatalf("%d model requests", len(requests))
	}
	for i, want := range map[int]bool{0: true, tries: false, tries + 1: true} {
		if requests[i].HasTool("change") != want {
			t.Fatalf("request %d offers the changing tool: %v, want %v", i, !want, want)
		}
	}
	b.say(rig.Requester, root, "continue")
	rig.Eventually(t, "the retry of the older request", func() bool { return len(b.model.Requests()) > tries+2 })
}

func TestKindsOfRuns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-6")
	b := newBench(t)
	resume := b.model.Pause()
	root := b.mention(rig.Requester, "", "STUB_LENGTH")
	b.requests(1)
	_, err := b.DB.Exec(context.Background(), "update runs set kind = 'unknown'")
	b.Must(err)
	b.stop()
	resume()
	b.start(run.Standard)
	if text := b.posted(root, "output limit").Plain(); strings.Contains(text, "Try again") {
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
	root := b.mention(rig.Requester, "", "STUB_LENGTH")
	b.until(root, "done")
	second := b.mention(rig.Colleague, root, "STUB_LENGTH")
	b.until(second, "done")
	b.press(rig.Colleague, b.Own(root)[1], "Try again")
	requests := b.requests(2*tries + 1)
	if requests[tries].HasTool("change") || requests[2*tries].HasTool("change") {
		t.Fatal("trying again gave a read-only request tools that change something")
	}
	b.handled()
	rig.Eventually(t, "the end of the second try", func() bool { return len(b.Own(root)) == 3 })
	b.press(rig.Requester, b.Own(root)[0], "Try again")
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
	root := b.mention(rig.Requester, "", "go")
	<-begun
	b.say(rig.Requester, root, "cancel")
	b.say(rig.Requester, root, "status")
	b.told(rig.Requester, "I’m stopping. If I had begun a change, I finish it first.")
	if n := len(b.Own(root)); n != 0 {
		t.Fatal("the thread says that the run stopped while its change is under way")
	}
	close(finish)
	b.posted(root, "Stopped.")
}

func TestAnswerThatSlackDoesNotTake(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-39")
	for words, heard := range map[string]func(b *bench, root string){
		"cancel": func(b *bench, root string) {
			b.told(rig.Requester, "Stopped.")
			b.posted(root, "next")
		},
		"stop": func(b *bench, root string) { b.posted(root, "Stopped by <@"+rig.Requester+">.") },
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
			root := b.mention(rig.Requester, "", "STUB_REPLY refused")
			rig.Eventually(t, "a second try", func() bool { return refused.Load() > 1 })
			b.mention(rig.Colleague, root, "STUB_REPLY next")
			b.mention(rig.Requester, root, "status")
			b.told(rig.Requester, "My answer is ready. Slack has not taken it yet")
			b.say(rig.Requester, root, words)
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
	root := b.mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	b.Clock.Advance(2 * time.Minute)
	var asked atomic.Int32
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			asked.Add(1)
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	b.mention(rig.Colleague, root, "something else")
	rig.Eventually(t, "another try", func() bool { return asked.Load() > 4 })
	if state := b.state(root); state != "waiting" {
		t.Fatalf("the question of somebody else is %s before Slack confirmed who may use the bot", state)
	}
}

func TestMessageThatKeepsFailingIsGivenUp(t *testing.T) {
	spec.Covers(t, "CTL-38")
	t.Parallel()
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY first")
	b.posted(root, "first")
	b.until(root, "done")
	_, err := b.DB.Exec(context.Background(), `create function refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic'; end $$;
		create trigger refuse before insert on runs for each row when (new.request like '%broken%') execute function refuse()`)
	b.Must(err)
	b.mention(rig.Requester, root, "broken")
	b.mention(rig.Requester, root, "STUB_REPLY second")
	b.posted(root, "second")
	b.told(rig.Requester, "I can’t take this request right now.")
}

func TestRefusingDatabaseIsNotHammered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-38")
	b := newBench(t)
	b.stop()
	failures := &problems{}
	b.Log = slog.New(slog.NewTextHandler(failures, nil))
	b.start(run.Standard)
	_, err := b.DB.Exec(context.Background(), `create function refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic'; end $$;
		create trigger refuse before update on slack_events for each row execute function refuse()`)
	b.Must(err)
	began := time.Now()
	root := b.mention(rig.Requester, "", "STUB_REPLY fine")
	rig.Eventually(t, "the first failure", func() bool { return strings.Contains(failures.all(), "slack event failed") })
	time.Sleep(300 * time.Millisecond)
	if n, took := strings.Count(failures.all(), "slack event failed"), time.Since(began); n > 1+int(took/time.Second) {
		t.Fatalf("%d tries within %s", n, took)
	}
	_, err = b.DB.Exec(context.Background(), "drop trigger refuse on slack_events")
	b.Must(err)
	b.posted(root, "fine")
}

func TestAPrivateNoteIsNotLost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-40")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY first")
	b.posted(root, "first")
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
	b.mention(rig.Requester, root, "status")
	rig.Eventually(t, "the refused note", func() bool {
		return tried.Load() > 0 && b.count("select count(*) from effects where key like 'reply:%'") == 0
	})
	b.stop()
	answers(fakeslack.Fault{Status: 503, AfterEffect: true})
	b.start(run.Standard)
	b.told(rig.Requester, "I’m not working in this thread right now.")
	b.handled()
	if n := len(b.Slack.Ephemerals(rig.Requester)); n != 1 {
		t.Fatalf("the note was sent %d times", n)
	}
}
