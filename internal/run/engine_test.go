package run_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type model struct {
	mu       sync.Mutex
	requests []llm.Request
	answer   func(ctx context.Context, n int, r llm.Request) (llm.Reply, error)
}

func (m *model) Send(ctx context.Context, _ llm.Model, r llm.Request) (llm.Reply, error) {
	m.mu.Lock()
	m.requests = append(m.requests, r)
	n := len(m.requests)
	m.mu.Unlock()
	return m.answer(ctx, n, r)
}

func (m *model) seen() []llm.Request {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.requests)
}

func text(s string) (llm.Reply, error) {
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: s}}, Stop: llm.StopEnd}, nil
}

func call(id, name, input string) (llm.Reply, error) {
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: "narration"}, {Kind: llm.Call, ID: id, Name: name, Input: json.RawMessage(input)}}, Stop: llm.StopCalls}, nil
}

func bare(_ context.Context, r run.Run, _ settings.Channel) ([]llm.Block, error) {
	return []llm.Block{{Kind: llm.Text, Text: r.Request}}, nil
}

type bench struct {
	*rig.Rig
	model   *model
	tools   []tool.Tool
	limits  run.Limits
	compose run.Compose
	stage   run.Staging
	box     *tool.Toolbox
	part    run.Part
}

func newBench(t *testing.T, answer func(ctx context.Context, n int, r llm.Request) (llm.Reply, error), tools ...tool.Tool) *bench {
	return &bench{Rig: rig.New(t), model: &model{answer: answer}, tools: tools, limits: run.Standard, compose: bare}
}

func (b *bench) engine() (*run.Engine, func()) {
	b.T.Helper()
	models, err := llm.NewCatalog(`[{"key":"sonnet","route":"fake","model":"m","webSearch":true},{"key":"opus","route":"fake","model":"m","label":"Claude Opus 5.5"}]`, "sonnet",
		map[string]llm.Provider{"fake": b.model}, func(llm.Model, int, *llm.Failure, time.Duration) {})
	b.Must(err)
	ctx, cancel := context.WithCancel(context.Background())
	offer := rig.Offering(b.tools)
	if b.box != nil {
		offer.Offer = func(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
			return b.box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, nil)
		}
	}
	e := run.New(ctx, run.Config{DB: b.DB, Guard: b.Guard, Models: models, Limits: b.limits, Log: b.Log, Now: b.Clock.Now, Sleep: b.Clock.Sleep, Compose: b.compose, Stage: b.stage, Parts: []run.Part{offer, b.part}})
	stop := func() {
		cancel()
		e.Wait()
	}
	b.T.Cleanup(stop)
	return e, stop
}

func (b *bench) accept(s access.Subject, text string) string {
	b.T.Helper()
	return b.start(run.Start{Subject: s, EventKey: s.Source, Text: text})
}

func (b *bench) start(s run.Start) string {
	b.T.Helper()
	var conversation string
	b.Must(b.DB.Tx(context.Background(), func(tx pgx.Tx) error {
		var err error
		conversation, _, err = run.Accept(context.Background(), tx, s)
		return err
	}))
	return conversation
}

func (b *bench) ask(e *run.Engine, text string) access.Subject {
	b.T.Helper()
	s := b.Ask(rig.Requester, "", text)
	e.Wake(b.accept(s, text))
	return s
}

func (b *bench) answers(s access.Subject, count int) []string {
	b.T.Helper()
	rig.Eventually(b.T, fmt.Sprintf("%d answers", count), func() bool { return len(b.Own(s.Thread)) >= count })
	var out []string
	for _, m := range b.Own(s.Thread) {
		out = append(out, m.Plain())
	}
	return out
}

func (b *bench) ended(s access.Subject) string {
	b.T.Helper()
	var outcome string
	rig.Eventually(b.T, "the end of the run", func() bool {
		var state string
		b.Must(b.DB.QueryRow(context.Background(), "select state, outcome from runs where source_ts = $1", s.Source).Scan(&state, &outcome))
		return state == "done"
	})
	return outcome
}

func contains(t *testing.T, text string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(text, w) {
			t.Fatalf("lacks %q:\n%s", w, text)
		}
	}
}

func lookup(run func(ctx context.Context) (tool.Result, error)) tool.Tool {
	return tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(ctx context.Context, _ tool.Request, _ struct{}) (tool.Result, error) { return run(ctx) })
}

func change(run func(ctx context.Context) (tool.Result, error)) tool.Tool {
	return tool.New(tool.Spec{Name: "change", Input: schema.Object(), Writes: true}, func(ctx context.Context, _ tool.Request, _ struct{}) (tool.Result, error) {
		return run(ctx)
	})
}

func TestRestartRepeatsReadsButNoWrites(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-9", "RUN-10")
	for _, writes := range []bool{false, true} {
		t.Run(fmt.Sprintf("writes=%v", writes), func(t *testing.T) {
			var calls atomic.Int32
			started, stopping := make(chan struct{}, 1), make(chan struct{})
			cutOff := func(ctx context.Context) (tool.Result, error) {
				if calls.Add(1) == 1 {
					started <- struct{}{}
					if writes {
						<-stopping
						return tool.Result{}, fmt.Errorf("the connection broke after the request was sent")
					}
					<-ctx.Done()
					return tool.Result{}, ctx.Err()
				}
				return tool.Result{Text: "second"}, nil
			}
			b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
				if last := r.Messages[len(r.Messages)-1].Blocks[0]; last.Kind == llm.Result {
					return text("result: " + last.Text)
				}
				if writes {
					return call("c1", "change", "{}")
				}
				return call("c1", "lookup", "{}")
			}, lookup(cutOff), change(cutOff))
			e, stop := b.engine()
			s := b.ask(e, "go")
			<-started
			time.AfterFunc(100*time.Millisecond, func() { close(stopping) })
			stop()
			if writes {
				_, err := b.DB.Exec(context.Background(), "delete from tool_results; ")
				b.Must(err)
				_, err = b.DB.Exec(context.Background(), "update effects set state = 'started', ended_at = null")
				b.Must(err)
			}
			e, _ = b.engine()
			if _, err := e.Recover(context.Background()); err != nil {
				t.Fatal(err)
			}
			got := b.answers(s, 1)[0]
			if writes {
				contains(t, got, "unknown whether this took effect")
				if n := calls.Load(); n != 1 {
					t.Fatalf("the write ran %d times", n)
				}
				return
			}
			contains(t, got, "result: second")
			if n := len(b.model.seen()); n != 2 {
				t.Fatalf("the stored model step ran again: %d requests", n)
			}
		})
	}
}

func TestRequestsOfAThreadRunInOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-5")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		time.Sleep(50 * time.Millisecond)
		last := r.Messages[len(r.Messages)-1].Blocks[0].Text
		return text(fmt.Sprintf("answer %d to %s after %d messages", n, last[strings.LastIndex(last, "\n")+1:], len(r.Messages)))
	})
	e, _ := b.engine()
	first := b.Ask(rig.Requester, "", "one")
	conversation := b.accept(first, "one")
	second := b.Ask(rig.Requester, first.Thread, "two")
	b.accept(second, "two")
	e.Wake(conversation)
	e.Wake(conversation)
	got := b.answers(first, 2)
	contains(t, got[0], "answer 1 to one after 1 messages")
	contains(t, got[1], "answer 2 to two after 3 messages")
}

func TestStepLimitForcesAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-16", "RUN-18")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if r.NoTools {
			return text(fmt.Sprintf("answer at step %d", n))
		}
		return call(fmt.Sprint("c", n), "lookup", "{}")
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "more"}, nil }))
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "answer at step 25")
}

func TestTimeLimitForcesAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-16", "RUN-18")
	var b *bench
	b = newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if r.NoTools {
			return text(fmt.Sprintf("answer at step %d", n))
		}
		return call(fmt.Sprint("c", n), "lookup", "{}")
	}, lookup(func(context.Context) (tool.Result, error) {
		b.Clock.Advance(130 * time.Second)
		return tool.Result{Text: "slow"}, nil
	}))
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "answer at step 3")
}

func TestACorrectionDuringTheLastReply(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-17", "CTL-48")
	for name, c := range map[string]struct {
		steps int
		took  []time.Duration
		first llm.Stop
		read  bool
	}{
		"while there is time":             {25, []time.Duration{0, 100 * time.Second}, llm.StopCalls, true},
		"at the last step":                {2, []time.Duration{0, 0}, llm.StopCalls, false},
		"with less time than it took":     {25, []time.Duration{0, 200 * time.Second}, llm.StopCalls, false},
		"with less than a reply may take": {25, []time.Duration{250 * time.Second, 10 * time.Second}, llm.StopCalls, false},
		"after a pause of the provider":   {25, []time.Duration{0, 0}, llm.StopPause, false},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			b = newBench(t, func(ctx context.Context, n int, r llm.Request) (llm.Reply, error) {
				if n > len(c.took) {
					return text("only May")
				}
				b.Clock.Advance(c.took[n-1])
				if n < len(c.took) && c.first == llm.StopPause {
					return llm.Reply{Stop: c.first, Blocks: []llm.Block{{Kind: llm.Text, Text: "Looking"}}}, nil
				}
				if n < len(c.took) {
					return call("c1", "lookup", "{}")
				}
				_, err := b.DB.Exec(ctx, "insert into corrections (run_id, source_ts, text) select id, '1700000000.000001', 'those of May' from runs")
				b.Must(err)
				return text("all orders")
			}, lookup(more))
			b.limits.Steps = c.steps
			e, _ := b.engine()
			s := b.ask(e, "count the orders")
			b.ended(s)
			got, seen := b.answers(s, 1), b.model.seen()
			if !c.read {
				if len(got) != 1 || len(seen) != 2 {
					t.Errorf("%d posts and %d requests", len(got), len(seen))
				}
				contains(t, got[0], "all orders\n\nA message that was sent while I was working arrived after I finished")
				return
			}
			if len(got) != 1 || len(seen) != 3 || !strings.HasPrefix(got[0], "only May\n") || strings.Contains(got[0], "arrived after") {
				t.Fatalf("%d requests, posts %q", len(seen), got)
			}
			if last := sent(seen[2]); !strings.HasSuffix(last, "those of May") || strings.Contains(last, "all orders") {
				t.Errorf("the model reads:\n%s", last)
			}
		})
	}
}

func TestRunsWithoutAnAnswerSayWhy(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-14", "RUN-15")
	reply := func(stop llm.Stop, blocks ...llm.Block) func(context.Context, int, llm.Request) (llm.Reply, error) {
		return func(context.Context, int, llm.Request) (llm.Reply, error) {
			return llm.Reply{Blocks: blocks, Stop: stop}, nil
		}
	}
	for name, c := range map[string]struct {
		answer func(context.Context, int, llm.Request) (llm.Reply, error)
		want   string
	}{
		"output limit": {reply(llm.StopLength, llm.Block{Kind: llm.Text, Text: "UNFINISHED"}), "My answer hit the model’s output limit before I could finish."},
		"no text":      {reply(llm.StopEnd), "I stopped before writing an answer."},
		"refused":      {reply(llm.StopRefuse, llm.Block{Kind: llm.Text, Text: "UNFINISHED"}), "The model declined to answer this."},
		"steps": {func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
			r, err := call(fmt.Sprint("c", n), "lookup", "{}")
			r.Blocks[0].Text = "UNFINISHED"
			return r, err
		}, "I used all 25 steps before I could finish."},
		"time": {func(ctx context.Context, _ int, _ llm.Request) (llm.Reply, error) {
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		}, "I ran out of time before I could finish."},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, c.answer, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "more"}, nil }))
			if name == "time" {
				b.limits.Work = 300 * time.Millisecond
			}
			e, _ := b.engine()
			got := b.answers(b.ask(e, "go"), 1)[0]
			contains(t, got, c.want, "Press Try again or reply `continue`", "⚠️ Stopped")
			if strings.Contains(got, "UNFINISHED") || strings.Contains(got, "narration") {
				t.Fatalf("unfinished text was posted:\n%s", got)
			}
		})
	}
}

func TestRequestsKeepTheirOrderWhateverStartedFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-5")
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		last := r.Messages[len(r.Messages)-1].Blocks
		return text("answer to " + last[len(last)-1].Text)
	})
	ctx := context.Background()
	early, err := b.DB.Begin(ctx)
	b.Must(err)
	defer early.Rollback(ctx)
	_, err = early.Exec(ctx, "select now()")
	b.Must(err)
	first := b.Ask(rig.Requester, "", "first")
	b.accept(first, "first")
	second := b.Ask(rig.Colleague, first.Thread, "second")
	conversation, _, err := run.Accept(ctx, early, run.Start{Subject: second, EventKey: second.Source, Text: "second"})
	b.Must(err)
	b.Must(early.Commit(ctx))
	e, _ := b.engine()
	e.Wake(conversation)
	got := b.answers(first, 2)
	contains(t, got[0], "answer to first")
	contains(t, got[1], "answer to second")
}

func (b *bench) endings() *[]string {
	var runs []string
	b.part.Ended = func(_ context.Context, r run.Run) { runs = append(runs, r.ID) }
	return &runs
}

func TestARunThatIsWithdrawnWhileNobodyWorksOnItLosesItsSigns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-6")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("done") })
	ended := b.endings()
	e, stop := b.engine()
	e.Interrupt(t.Context(), run.Run{ID: "withdrawn", State: "done"})
	e.Interrupt(t.Context(), run.Run{ID: "answered", State: "waiting"})
	stop()
	if !slices.Equal(*ended, []string{"withdrawn"}) {
		t.Fatalf("the signs of %q were removed", *ended)
	}
}

func TestARunThatWaitsForAnAnswerShowsNoSigns(t *testing.T) {
	spec.Covers(t, "SLK-6")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		return call("c1", "ask_user", `{"question":"Which one?"}`)
	})
	ended := b.endings()
	e, stop := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "Which one?")
	stop()
	if len(*ended) != 1 {
		t.Fatalf("the signs were removed %d times", len(*ended))
	}
}

func TestOnlySoManyRunsWorkAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-17")
	var working, most atomic.Int32
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		n := working.Add(1)
		for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
		}
		for end := time.Now().Add(patience.For(3 * time.Second)); most.Load() < 16 && time.Now().Before(end); {
			time.Sleep(time.Millisecond)
		}
		time.Sleep(60 * time.Millisecond)
		working.Add(-1)
		return text("done")
	})
	e, _ := b.engine()
	var asked []access.Subject
	for range 40 {
		asked = append(asked, b.ask(e, "go"))
	}
	for _, s := range asked {
		b.answers(s, 1)
	}
	if got := most.Load(); got != 16 {
		t.Fatalf("%d runs worked at the same time, want 16", got)
	}
}

func TestAnswerIsPostedOnceWhenThePostIsUncertain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-11")
	for _, reached := range []bool{true, false} {
		t.Run(fmt.Sprintf("reached=%v", reached), func(t *testing.T) {
			b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("the answer") })
			var posts atomic.Int32
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method == "chat.postMessage" && posts.Add(1) == 1 {
					return &fakeslack.Fault{AfterEffect: reached}
				}
				return nil
			})
			e, _ := b.engine()
			start := b.Clock.Now()
			s := b.ask(e, "go")
			if got := b.ended(s); got != "answer" {
				t.Fatalf("outcome %q", got)
			}
			if n := len(b.Own(s.Thread)); n != 1 {
				t.Fatalf("%d answers in the thread", n)
			}
			if waited := b.Clock.Now().Sub(start); !reached && waited < time.Minute {
				t.Fatalf("posted again after %s, before the first post was certainly lost", waited)
			}
		})
	}
}

func TestTheWaitForALostPostStartsWhenItWasSent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-11")
	for _, crash := range []bool{false, true} {
		t.Run(fmt.Sprintf("crash=%v", crash), func(t *testing.T) {
			b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("the answer") })
			lost := make(chan struct{})
			hold := make(chan struct{})
			defer close(hold)
			var posts atomic.Int32
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method != "chat.postMessage" || posts.Add(1) > 1 {
					return nil
				}
				_, err := b.DB.Exec(context.Background(), "update effects set started_at = now() - interval '5 minutes'")
				b.Must(err)
				close(lost)
				if crash {
					return &fakeslack.Fault{Hold: hold, Status: 503}
				}
				return &fakeslack.Fault{Status: 503}
			})
			e, stop := b.engine()
			s := b.ask(e, "go")
			<-lost
			if crash {
				stop()
				e, _ = b.engine()
				if _, err := e.Recover(context.Background()); err != nil {
					t.Fatal(err)
				}
			}
			start := b.Clock.Now()
			b.ended(s)
			if n, waited := len(b.Own(s.Thread)), b.Clock.Now().Sub(start); n != 1 || waited < time.Minute {
				t.Fatalf("%d answers, the second post came after %s", n, waited)
			}
		})
	}
}

func TestLostAccessEndsTheRun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-2")
	for name, revoke := range map[string]func(b *bench){
		"left":     func(b *bench) { b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) },
		"disabled": func(b *bench) { disable(b) },
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			var calls atomic.Int32
			b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
				return llm.Reply{Stop: llm.StopCalls, Blocks: []llm.Block{
					{Kind: llm.Call, ID: "a", Name: "lookup", Input: json.RawMessage("{}")},
					{Kind: llm.Call, ID: "b", Name: "lookup", Input: json.RawMessage("{}")},
				}}, nil
			}, lookup(func(context.Context) (tool.Result, error) {
				if calls.Add(1) == 1 {
					revoke(b)
					b.Clock.Advance(61 * time.Second)
				}
				return tool.Result{Text: "x"}, nil
			}))
			e, _ := b.engine()
			s := b.ask(e, "go")
			if got := b.ended(s); got != "canceled" {
				t.Fatalf("outcome %q", got)
			}
			if n := calls.Load(); n != 1 {
				t.Fatalf("%d calls ran, want only the one before access was lost", n)
			}
			if n := len(b.Own(s.Thread)); n != 0 {
				t.Fatalf("%d posts after access was lost", n)
			}
		})
	}
}

func disable(b *bench) {
	_, err := b.DB.Exec(context.Background(), "update channels set enabled = false")
	b.Must(err)
}

func TestAnswerIsWithheldOrKept(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-3", "ACC-8")
	t.Run("withheld for good after access was lost", func(t *testing.T) {
		var b *bench
		b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
			b.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
			b.Clock.Advance(6 * time.Second)
			before := len(b.Slack.Calls("conversations.members"))
			go func() {
				for len(b.Slack.Calls("conversations.members")) == before {
					time.Sleep(time.Millisecond)
				}
				b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
			}()
			return text("secret")
		})
		e, _ := b.engine()
		s := b.ask(e, "go")
		if got := b.ended(s); got != "withheld" {
			t.Fatalf("outcome %q", got)
		}
		if n := len(b.Slack.Calls("chat.postMessage")); n != 0 {
			t.Fatalf("%d posts", n)
		}
	})
	t.Run("kept while Slack does not answer", func(t *testing.T) {
		var down atomic.Bool
		var refused atomic.Int32
		var b *bench
		b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
			down.Store(true)
			b.Clock.Advance(6 * time.Second)
			return text("kept")
		})
		b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if down.Load() && method == "conversations.members" {
				if refused.Add(1) == 4 {
					down.Store(false)
				}
				return &fakeslack.Fault{Status: 503}
			}
			return nil
		})
		e, _ := b.engine()
		contains(t, b.answers(b.ask(e, "go"), 1)[0], "kept")
	})
}

func TestWhoMentionedTheBotIsToldThatTheResultIsWithheld(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-13")
	const note = "I can’t show the result here, because access to this thread changed. Ask again in a new thread."
	left := func(b *bench) { b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) }
	for name, c := range map[string]struct {
		kind   string
		revoke func(b *bench)
		calls  bool
		notes  int
	}{
		"before a call":                    {run.Mention, disable, true, 1},
		"before the answer":                {run.Mention, disable, false, 1},
		"shared before the answer":         {run.Mention, func(b *bench) { b.Slack.SetShared(rig.Channel, true) }, false, 1},
		"a reply without a mention":        {run.Reply, disable, false, 0},
		"a button of somebody else":        {run.AgainOther, disable, false, 0},
		"who left the channel":             {run.Mention, left, false, 0},
		"a call of who left the channel":   {run.Mention, left, true, 0},
		"a request that was deleted since": {run.Mention, func(b *bench) { b.Slack.Delete(rig.Channel, b.Slack.Channel(rig.Channel)[0].TS) }, false, 0},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
				c.revoke(b)
				b.Clock.Advance(61 * time.Second)
				if c.calls {
					return call("a", "lookup", "{}")
				}
				return text("the secret result")
			}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
			e, _ := b.engine()
			s := b.Ask(rig.Requester, "", "go")
			e.Wake(b.start(run.Start{Subject: s, EventKey: s.Source, Kind: c.kind, Text: "go"}))
			b.ended(s)
			told := b.Slack.Ephemerals(rig.Requester)
			if len(told) != c.notes || len(b.Own(s.Thread)) != 0 {
				t.Fatalf("%d notes, want %d, and %d posts", len(told), c.notes, len(b.Own(s.Thread)))
			}
			if c.notes > 0 && told[0].Plain() != note {
				t.Errorf("told: %s", told[0].Plain())
			}
		})
	}
}

func TestTheNoteAboutAWithheldResultComesOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-13")
	var b *bench
	b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		disable(b)
		return text("the secret result")
	})
	never := make(chan struct{})
	defer close(never)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method != "chat.postEphemeral" {
			return nil
		}
		return &fakeslack.Fault{AfterEffect: true, Hold: never}
	})
	e, stop := b.engine()
	s := b.ask(e, "go")
	rig.Eventually(t, "the note", func() bool { return len(b.Slack.Calls("chat.postEphemeral")) > 0 })
	stop()
	e, _ = b.engine()
	_, err := e.Recover(context.Background())
	b.Must(err)
	if got := b.ended(s); got != "withheld" {
		t.Errorf("outcome %q", got)
	}
	if n := len(b.Slack.Calls("chat.postEphemeral")); n != 1 {
		t.Errorf("the note is sent %d times", n)
	}
}

func TestDeletedRequestIsWithdrawn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-4")
	for name, c := range map[string]struct {
		change func(b *bench, s access.Subject)
		posts  int
	}{
		"deleted": {func(b *bench, s access.Subject) { b.Slack.Delete(rig.Channel, s.Source) }, 0},
		"edited":  {func(b *bench, s access.Subject) { b.Slack.Edit(rig.Channel, s.Source, "something else") }, 1},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			asked := make(chan access.Subject, 1)
			b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
				c.change(b, <-asked)
				b.Clock.Advance(11 * time.Second)
				return text("answer")
			})
			e, _ := b.engine()
			s := b.Ask(rig.Requester, "", "go")
			asked <- s
			e.Wake(b.accept(s, "go"))
			b.ended(s)
			if n := len(b.Own(s.Thread)); n != c.posts {
				t.Fatalf("%d posts, want %d", n, c.posts)
			}
		})
	}
}

func TestAStopAtTheMomentOfTheAnswerHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-2")
	b := newBench(t, answering("the answer"))
	b.stage = func(ctx context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
		if r.Steps == 1 {
			b.Must(b.DB.Tx(ctx, func(tx pgx.Tx) error {
				thread, err := run.Lock(ctx, tx, r.Subject())
				if err == nil {
					_, _, err = thread.Stop(ctx, "Stopped.")
				}
				return err
			}))
		}
		return run.Stage{Limits: run.Standard}, nil
	}
	e, _ := b.engine()
	s := b.ask(e, "go")
	if got := b.ended(s); got != "canceled" {
		t.Errorf("outcome %q", got)
	}
	if got := b.Own(s.Thread); len(got) != 1 || got[0].Text != "Stopped." {
		t.Errorf("posts %+v", got)
	}
}
