package run_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type journal struct{ rig.Journal }

func (j *journal) lines(message string) []map[string]any {
	var out []map[string]any
	for line := range strings.Lines(j.String()) {
		var fields map[string]any
		if json.Unmarshal([]byte(line), &fields) == nil && fields["msg"] == message {
			out = append(out, fields)
		}
	}
	return out
}

func (b *bench) journal() *journal {
	j := &journal{}
	b.Log = slog.New(slog.NewJSONHandler(j, nil))
	return j
}

func asks(r llm.Request, word string) bool {
	return strings.Contains(llm.JoinText(r.Messages[len(r.Messages)-1].Blocks), word)
}

func TestACrashEndsOneRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-9")
	b := newBench(t, func(ctx context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if asks(r, "in the model") {
			panic("a bug in the model")
		}
		if asks(r, "held") {
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		}
		return text("fine")
	})
	log := b.journal()
	b.compose = func(ctx context.Context, r run.Run, c settings.Channel) ([]llm.Block, error) {
		if strings.Contains(r.Request, "beside the request") {
			var all crash.Group
			all.Go(func() { panic("a bug in a goroutine") })
			all.Wait()
		}
		return bare(ctx, r, c)
	}
	b.part.Buttons = func(_ context.Context, r run.Run, _ bool) []any {
		if strings.Contains(r.Request, "at the answer") && r.Outcome == "answer" || strings.Contains(r.Request, "always at the end") {
			panic("a bug in the buttons")
		}
		return nil
	}
	e, _ := b.engine()
	held := b.ask(e, "held")
	for _, where := range []string{"in the model", "beside the request", "at the answer"} {
		s := b.ask(e, where)
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Press Try again")
		if got := b.ended(s); got != "failed" {
			t.Fatalf("%s: outcome %q", where, got)
		}
	}
	if s := b.ask(e, "always at the end"); b.ended(s) != "withheld" || len(b.Own(s.Thread)) != 0 {
		t.Fatal("a request whose notice crashes too is not closed")
	}
	contains(t, b.answers(b.ask(e, "an ordinary one"), 1)[0], "fine")
	if n := len(b.Own(held.Thread)); n != 0 {
		t.Fatalf("a crash elsewhere posted %d times in the thread of a request that works", n)
	}
	if n := len(log.lines("run crashed")); n != 5 {
		t.Fatalf("%d crashes in the log, want 5", n)
	}
}

func TestACrashDropsNoCorrection(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-17", "OPS-9")
	var b *bench
	b = newBench(t, func(ctx context.Context, _ int, _ llm.Request) (llm.Reply, error) {
		_, err := b.DB.Exec(ctx, "insert into corrections (run_id, source_ts, text) select id, '1700000000.000001', 'also this' from runs")
		b.Must(err)
		panic("a bug in the model")
	})
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "crash"), 1)[0], "Something went wrong and I couldn’t finish this.", "arrived after I finished")
}

func TestACrashWhereNobodyAsked(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-9", "HOK-13", "REP-17")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { panic("a bug in the model") })
	log := b.journal()
	e, _ := b.engine()
	alert := b.Ask(rig.Requester, "", "disk full")
	for _, start := range []run.Start{
		{Subject: access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, User: rig.Requester}, Kind: run.Webhook, Trigger: settings.Trigger{ID: "one"}},
		{Subject: alert, Kind: run.Alert},
	} {
		start.EventKey, start.Text = "delivery "+start.Kind, "x"
		var conversation string
		b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
			conversation, _, err = run.Accept(t.Context(), tx, start)
			return err
		}))
		e.Wake(conversation)
		if got := b.ended(start.Subject); got != "failed" {
			t.Errorf("%s: outcome %s", start.Kind, got)
		}
		if told := log.lines("run ended without an answer; nothing is posted"); len(told) != 1 || told[0]["trigger"] != "one" {
			t.Errorf("%s: logged %v", start.Kind, told)
		}
	}
	posts := b.Own(alert.Thread)
	if n := len(b.Slack.Channel(rig.Channel)); n != 2 || len(posts) != 1 {
		t.Fatalf("%d messages in the channel, %d below the alert, want one there and none for the webhook", n, len(posts))
	}
	if got := posts[0].Plain(); !strings.HasPrefix(got, "Something went wrong and I couldn’t finish this.") || len(posts[0].Buttons()) != 1 {
		t.Errorf("below the alert stands %q", got)
	}
}

func (b *bench) dies(at string, waiting ...string) {
	b.T.Helper()
	own, err := db.Open(context.Background(), b.DB.Config().ConnString())
	b.Must(err)
	shared, asked := b.DB, len(b.model.seen())
	b.DB = own
	e, stop := b.engine()
	b.DB = shared
	e.Wake(at)
	rig.Eventually(b.T, "the work on the request", func() bool { return len(b.model.seen()) > asked })
	for _, conversation := range waiting {
		e.Wake(conversation)
	}
	own.Close()
	stop()
	b.Must(b.DB.Tx(context.Background(), func(tx pgx.Tx) error { return run.CountCrash(context.Background(), tx) }))
}

func (b *bench) deaths(s access.Subject) int {
	b.T.Helper()
	return b.Count("select crashes from runs where source_ts = $1", s.Source)
}

func TestARequestThatKillsTheProcessIsGivenUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-12", "OPS-29")
	var deadly atomic.Bool
	b := newBench(t, func(ctx context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if deadly.Load() {
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		}
		if len(r.Messages) == 1 {
			return call("a", "lookup", "{}")
		}
		return text("fine")
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	b.limits.Parallel = 1
	s := b.Ask(rig.Requester, "", "too much")
	conversation := b.accept(s, "too much")
	behind := b.Ask(rig.Requester, s.Thread, "behind it")
	b.accept(behind, "behind it")
	elsewhere := b.Ask(rig.Colleague, "", "elsewhere")
	other := b.accept(elsewhere, "elsewhere")
	deadly.Store(true)
	for range 2 {
		b.dies(conversation, other)
	}
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error { return run.ForgiveCrashes(t.Context(), tx) }))
	for range 3 {
		b.dies(conversation, other)
	}
	if n := b.deaths(s); n != 3 {
		t.Fatalf("%d deaths counted after a stop that went well, want 3", n)
	}
	if n, more := b.deaths(behind), b.deaths(elsewhere); n+more != 0 {
		t.Errorf("%d deaths counted for the request behind it and %d for the one in another thread, which only waited", n, more)
	}
	deadly.Store(false)
	asked := len(b.model.seen())
	e, _ := b.engine()
	e.Wake(conversation)
	e.Wake(other)
	answers := b.answers(s, 2)
	contains(t, answers[0], "Something went wrong and I couldn’t finish this.", "Press Try again")
	contains(t, answers[1], "fine")
	contains(t, b.answers(elsewhere, 1)[0], "fine")
	for _, r := range b.model.seen()[asked:] {
		if asks(r, "too much") {
			t.Fatal("the request that kills the process was tried again")
		}
	}
	s = b.Ask(rig.Requester, "", "enough")
	conversation = b.accept(s, "enough")
	deadly.Store(true)
	for range 2 {
		b.dies(conversation)
	}
	deadly.Store(false)
	e.Wake(conversation)
	contains(t, b.answers(s, 1)[0], "fine")
	if n := b.deaths(s); n != 0 {
		t.Fatalf("%d deaths still counted after a stored step", n)
	}
}

func TestARequestThatCannotGoOnIsGivenUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-12")
	b := newBench(t, answering("fine"))
	log := b.journal()
	e, _ := b.engine()
	s := b.ask(e, "one")
	b.ended(s)
	_, err := b.DB.Exec(t.Context(), "update messages set blocks = '{}'")
	b.Must(err)
	next := b.follow(e, s, "two")
	contains(t, b.answers(s, 2)[1], "Something went wrong and I couldn’t finish this.", "Press Try again")
	if got := b.ended(next); got != "failed" {
		t.Errorf("outcome %q", got)
	}
	if n := len(log.lines("run interrupted; it continues from its last step")); n != 3 {
		t.Errorf("%d interruptions in the log, want 3", n)
	}
}

func TestOneLineForEachRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-7")
	b := newBench(t, func(ctx context.Context, _ int, r llm.Request) (llm.Reply, error) {
		switch {
		case asks(r, "ask"):
			return call("q", "ask_user", `{"question":"Which one?"}`)
		case asks(r, "hold"):
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		case asks(r, "look"):
			return llm.Reply{Stop: llm.StopCalls, Blocks: []llm.Block{
				{Kind: llm.Call, ID: "a", Name: "lookup", Input: json.RawMessage("{}")},
				{Kind: llm.Call, ID: "b", Name: "gone", Input: json.RawMessage("{}")},
			}}, nil
		}
		return text("fine")
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	log := b.journal()
	e, stop := b.engine()
	line := func(source string) map[string]any {
		t.Helper()
		var id string
		b.Must(b.DB.QueryRow(t.Context(), "select id::text from runs where source_ts = $1", source).Scan(&id))
		var found []map[string]any
		rig.Eventually(t, "the line of the request", func() bool {
			found = nil
			for _, one := range log.lines("request finished") {
				if one["run"] == id {
					found = append(found, one)
				}
			}
			return len(found) > 0
		})
		if len(found) != 1 {
			t.Fatalf("%d lines for one request", len(found))
		}
		return found[0]
	}
	s := b.ask(e, "look")
	b.ended(s)
	got := line(s.Source)
	for name, want := range map[string]any{"channel": rig.Channel, "thread": s.Thread, "user": rig.Requester, "kind": "mention", "outcome": "answer", "model": "sonnet", "steps": 2.0, "tools": 2.0, "tools_failed": 1.0, "usd": nil} {
		if value, ok := got[name]; !ok || value != want {
			t.Errorf("%s is %v, want %v", name, value, want)
		}
	}
	for _, name := range []string{"input", "output", "cache_read", "cache_write", "worked_s", "took_s", "effort"} {
		if _, ok := got[name]; !ok {
			t.Errorf("the line lacks %s", name)
		}
	}
	asked := b.ask(e, "ask")
	b.answers(asked, 1)
	b.ended(b.follow(e, asked, "another"))
	if got := line(asked.Source)["outcome"]; got != "unanswered" {
		t.Errorf("outcome %v of a question that was given up", got)
	}
	held := b.ask(e, "hold")
	rig.Eventually(t, "the model request", func() bool { seen := b.model.seen(); return asks(seen[len(seen)-1], "hold") })
	var gone []run.Run
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
		gone, err = run.Withdraw(t.Context(), tx, held)
		return err
	}))
	for _, r := range gone {
		e.Interrupt(t.Context(), r)
	}
	if got := line(held.Source)["outcome"]; got != "canceled" {
		t.Errorf("outcome %v of a withdrawn request", got)
	}
	stop()
	last := b.Ask(rig.Requester, "", "over")
	b.accept(last, "over")
	_, err := b.DB.Exec(t.Context(), "update runs set state = 'done', outcome = 'answer', ended_at = now() where source_ts = $1", last.Source)
	b.Must(err)
	e, _ = b.engine()
	_, err = e.Recover(t.Context())
	b.Must(err)
	line(last.Source)
	if n := len(log.lines("request finished")); n != 5 {
		t.Errorf("%d lines for 5 requests", n)
	}
}

func claudeSends(t *testing.T) llm.Sent {
	t.Helper()
	server := httptest.NewTLSServer(fakemodel.New().Handler())
	t.Cleanup(server.Close)
	models, err := llm.Open(`[{"key":"claude","route":"anthropic","model":"claude-opus-5-6"}]`, "claude", llm.Connections{Anthropic: llm.Connection{URL: server.URL + "/v1", Key: fakemodel.Key}}, server.Client(), func(llm.Model, int, *llm.Failure, time.Duration) {})
	if err != nil {
		t.Fatal(err)
	}
	reply, err := models.Send(t.Context(), models.Model("claude"), llm.Request{Messages: []llm.Message{{Role: llm.User, Blocks: []llm.Block{{Kind: llm.Text, Text: "go"}}}}})
	if err != nil {
		t.Fatal(err)
	}
	return reply.Sent
}

func (j *journal) compared() []any {
	var out []any
	for _, one := range j.lines("model step") {
		out = append(out, one["model"], one["prefix_same"])
	}
	return out
}

func TestAnotherModelHasItsOwnCache(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-36")
	sent, steps := claudeSends(t), atomic.Int32{}
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		reply, _ := text("done")
		if n := steps.Add(1); n < 4 {
			reply, _ = call(string('a'+n), "lookup", "{}")
		}
		reply.Sent = sent
		return reply, nil
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	b.stage = func(_ context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
		stage := run.Stage{Limits: run.Standard}
		if r.Steps >= 2 {
			stage.Model = "opus"
		}
		return stage, nil
	}
	log := b.journal()
	e, _ := b.engine()
	b.ended(b.ask(e, "go"))
	if got, want := log.compared(), []any{"sonnet", nil, "sonnet", true, "opus", nil, "opus", true}; !slices.Equal(got, want) {
		t.Errorf("the steps compare as %v, want %v", got, want)
	}
}

func TestTheFirstStepHasNothingToCompareWith(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-34")
	sent, steps, held := claudeSends(t), atomic.Int32{}, make(chan struct{})
	b := newBench(t, func(ctx context.Context, _ int, _ llm.Request) (llm.Reply, error) {
		reply, _ := text("done")
		switch n := steps.Add(1); n {
		case 3:
			close(held)
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		case 1, 2, 4:
			reply, _ = call(string('a'+n), "lookup", "{}")
		}
		reply.Sent = sent
		return reply, nil
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	log := b.journal()
	e, stop := b.engine()
	s := b.ask(e, "go")
	<-held
	stop()
	e, _ = b.engine()
	_, err := e.Recover(t.Context())
	b.Must(err)
	b.ended(s)
	b.ended(b.follow(e, s, "and now"))
	if got, want := log.compared(), []any{"sonnet", nil, "sonnet", true, "sonnet", nil, "sonnet", true, "sonnet", nil}; !slices.Equal(got, want) {
		t.Errorf("before and after a restart and in the next request the steps compare as %v, want %v", got, want)
	}
}

func TestAStepAfterAPauseHasNothingToCompareWith(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-37")
	sent, looked := claudeSends(t), atomic.Int32{}
	var b *bench
	silent := func(time.Duration) {}
	b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		reply, _ := text("done")
		if n < 4 {
			reply, _ = call(string(rune('a'+n)), "lookup", "{}")
		}
		reply.Sent = sent
		return reply, nil
	}, lookup(func(context.Context) (tool.Result, error) {
		if looked.Add(1) == 2 {
			b.Clock.Advance(61 * time.Second)
			silent(time.Minute)
		}
		return tool.Result{Text: "x"}, nil
	}))
	silent = b.unsaid(fakeslack.Fault{Status: 503})
	log := b.journal()
	e, _ := b.engine()
	b.ended(b.ask(e, "go"))
	if n := len(log.lines("run waits: slack does not say who may use the bot")); n == 0 {
		t.Fatal("the request did not pause")
	}
	if got, want := log.compared(), []any{"sonnet", nil, "sonnet", true, "sonnet", nil, "sonnet", true}; !slices.Equal(got, want) {
		t.Errorf("before and after a pause the steps compare as %v, want %v", got, want)
	}
}

func TestOldConversationsAreForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-15")
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if asks(r, "look") {
			return call("a", "lookup", "{}")
		}
		return text("fine")
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	e, _ := b.engine()
	old, recent, revived := b.ask(e, "look at the old one"), b.ask(e, "look at the recent one"), b.ask(e, "look at the revived one")
	for _, s := range []string{old.Source, recent.Source, revived.Source} {
		rig.Eventually(t, "the answer", func() bool {
			var done bool
			b.Must(b.DB.QueryRow(t.Context(), "select state = 'done' from runs where source_ts = $1", s).Scan(&done))
			return done
		})
	}
	days := func(source string, n int) {
		_, err := b.DB.Exec(t.Context(), `with r as (update runs set created_at = now() - make_interval(days => $2) where source_ts = $1 returning id, conversation_id),
			e as (update effects set started_at = now() - make_interval(days => $2) where key like '%' || (select id from r) || '%'),
			l as (insert into conversation_links (conversation_id, link) select conversation_id, 'x' from r),
			a as (insert into attachments (conversation_id, file_id, name, mime, bytes, message_ts) select conversation_id, 'F1', 'a', 'text/plain', 1, '1.1' from r)
			update conversations set created_at = now() - make_interval(days => $2), muted = true where id = (select conversation_id from r)`, source, n)
		b.Must(err)
	}
	days(old.Source, 91)
	days(recent.Source, 89)
	days(revived.Source, 200)
	b.ended(b.follow(e, revived, "again"))
	held := func(thread string) (messages, results, links, files, runs, effects, epoch int) {
		b.Must(b.DB.QueryRow(t.Context(), `select (select count(*) from messages m where m.conversation_id = c.id), (select count(*) from tool_results t join runs r on r.id = t.run_id where r.conversation_id = c.id),
			(select count(*) from conversation_links l where l.conversation_id = c.id), (select count(*) from attachments a where a.conversation_id = c.id),
			(select count(*) from runs r where r.conversation_id = c.id and r.request <> '' and r.answer <> ''), (select count(*) from effects e join runs r on e.key like '%' || r.id || '%' where r.conversation_id = c.id), epoch
			from conversations c where thread_ts = $1 and muted`, thread).Scan(&messages, &results, &links, &files, &runs, &effects, &epoch))
		return
	}
	b.Must(run.Forget(t.Context(), b.DB, time.Now()))
	b.Must(run.Forget(t.Context(), b.DB, time.Now()))
	if messages, results, links, files, runs, effects, epoch := held(old.Thread); messages+results+links+files+effects != 0 || runs != 1 || epoch != 2 {
		t.Errorf("of the old conversation are left %d messages, %d results, %d links, %d files, %d effects and %d runs; epoch %d", messages, results, links, files, effects, runs, epoch)
	}
	for _, s := range []string{recent.Thread, revived.Thread} {
		if messages, results, links, files, _, _, epoch := held(s); messages < 4 || results != 1 || links != 1 || files != 1 || epoch != 1 {
			t.Errorf("a conversation in use has %d messages, %d results, %d links, %d files, epoch %d", messages, results, links, files, epoch)
		}
	}
	s := b.follow(e, old, "are you still there")
	b.ended(s)
	seen := b.model.seen()
	if last := seen[len(seen)-1]; len(last.Messages) != 1 {
		t.Errorf("the first request after that has %d messages, want its own only", len(last.Messages))
	}
}

func TestAQuestionNobodyAnsweredIsForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-15")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		return call("q", "ask_user", `{"question":"Which one?"}`)
	})
	e, _ := b.engine()
	s := b.ask(e, "ask")
	b.answers(s, 1)
	rig.Eventually(t, "the question", func() bool {
		var waits bool
		b.Must(b.DB.QueryRow(t.Context(), "select state = 'waiting' from runs").Scan(&waits))
		return waits
	})
	b.Must(run.Forget(t.Context(), b.DB, time.Now().Add(91*24*time.Hour)))
	var state, outcome string
	var messages int
	b.Must(b.DB.QueryRow(t.Context(), "select state, outcome, (select count(*) from messages) from runs").Scan(&state, &outcome, &messages))
	if state != "done" || outcome != "unanswered" || messages != 0 {
		t.Errorf("the run is %s, %s with %d messages", state, outcome, messages)
	}
}

func TestACrashInAGoroutineIsOneOfItsCaller(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-9")
	err := crash.Guard(func() error {
		var all crash.Group
		all.Go(func() {})
		all.Go(func() { panic("a bug") })
		all.Wait()
		return errors.New("went on")
	})
	if bug := crash.Of(err); bug == nil || bug.Cause != "a bug" || !strings.Contains(bug.Stack, "TestACrashInAGoroutineIsOneOfItsCaller") {
		t.Fatalf("got %v", err)
	}
	if strings.Contains(err.Error(), "a bug in") || crash.Of(errors.New("x")) != nil {
		t.Fatal("the text of the error shows the cause")
	}
}

func TestAStopFinishesTheChangeThatHasBegun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-13")
	begun, finish := make(chan struct{}), make(chan struct{})
	var changes atomic.Int32
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if last := r.Messages[len(r.Messages)-1].Blocks[0]; last.Kind == llm.Result {
			return text("the change says " + last.Text)
		}
		return call("c1", "change", "{}")
	}, change(func(ctx context.Context) (tool.Result, error) {
		changes.Add(1)
		close(begun)
		<-finish
		return tool.Result{Text: "made"}, ctx.Err()
	}))
	e, stop := b.engine()
	s := b.ask(e, "go")
	<-begun
	stopped := make(chan struct{})
	go func() {
		stop()
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("the engine stopped in the middle of a change")
	case <-time.After(200 * time.Millisecond):
	}
	close(finish)
	<-stopped
	if n := len(b.model.seen()); n != 1 || len(b.Own(s.Thread)) != 0 {
		t.Fatalf("a stopped engine went on: %d model requests", n)
	}
	e, _ = b.engine()
	if _, err := e.Recover(t.Context()); err != nil {
		t.Fatal(err)
	}
	contains(t, b.answers(s, 1)[0], "the change says made")
	if n := changes.Load(); n != 1 {
		t.Fatalf("the change was made %d times", n)
	}
}

func TestAskChangesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-20")
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if len(r.Messages) == 1 {
			return call("c1", "change", "{}")
		}
		return call("q", "ask_user", `{"question":"Which one?"}`)
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{}, nil }), change(func(context.Context) (tool.Result, error) {
		t.Error("lumi ask changed something")
		return tool.Result{}, nil
	}))
	e, _ := b.engine()
	var conversation string
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
		conversation, _, err = run.Accept(t.Context(), tx, run.Start{Subject: b.Ask(rig.Requester, "", "go"), EventKey: "ask", Kind: run.Ask, Text: "go"})
		return err
	}))
	tried, err := e.Try(t.Context(), conversation)
	b.Must(err)
	if tried.Question == nil || tried.Question.Text != "Which one?" {
		t.Errorf("the question of the model: %+v", tried.Question)
	}
	requests := b.model.seen()
	if len(requests) != 2 || !offers(requests[0], "lookup") || !offers(requests[0], "ask_user") || offers(requests[0], "change") {
		t.Errorf("%d requests with %+v", len(requests), requests[0].Tools)
	}
	contains(t, requests[1].Messages[2].Blocks[0].Text, `There is no tool named "change" here now`)
}

func offers(r llm.Request, name string) bool {
	return slices.ContainsFunc(r.Tools, func(one llm.ToolDef) bool { return one.Name == name })
}

func TestEveryTableOfAConversationIsForgottenOrKept(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-15")
	b := newBench(t, nil)
	forgotten := []string{"attachments", "change_reviews", "conversation_links", "messages", "tool_results"}
	kept := []string{"allowed_projects", "bound", "corrections", "folds", "followed", "followups", "gitlab_comments", "offers", "operational_note_calls", "plans", "progress", "publications", "questions", "reviews", "routes", "run_connections", "sandboxes", "votes"}
	rows, err := b.DB.Query(t.Context(), `select distinct conrelid::regclass::text from pg_constraint
		where contype = 'f' and confrelid in ('conversations'::regclass, 'runs'::regclass) and conrelid <> 'runs'::regclass order by 1`)
	b.Must(err)
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	b.Must(err)
	for _, table := range tables {
		if slices.Contains(forgotten, table) == slices.Contains(kept, table) {
			t.Errorf("%s belongs to a conversation or a run: delete it in Forget and name it as forgotten here, or name it as kept", table)
		}
	}
}
