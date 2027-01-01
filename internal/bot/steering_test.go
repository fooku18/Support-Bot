package bot_test

import (
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const fromColleague = "<@" + rig.Colleague + ">, who did not make the request, sent this while you were working. Take it into account from now on; where it conflicts with the request or with an earlier message, it wins:\n\n"

func (b *bench) steer(root string) {
	b.T.Helper()
	tag, err := b.DB.Exec(context.Background(), "update conversations set steered = true where thread_ts = $1", root)
	b.Must(err)
	if tag.RowsAffected() != 1 {
		b.T.Fatal("there is no such thread")
	}
}

func (b *bench) steered(root string) bool {
	return b.Count("select count(*) from conversations where thread_ts = $1 and steered", root) == 1
}

func (b *bench) eyes(ts string, want bool) {
	b.T.Helper()
	if m, _ := b.Slack.Message(rig.Channel, ts); (len(m.Reactions["eyes"]) > 0) != want {
		b.T.Errorf("👀 on %q is %v, want %v", m.Text, !want, want)
	}
}

func named() tool.Tool {
	return tool.New(tool.Spec{Name: "named", InName: true, Always: true, Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "found"}, nil
	})
}

func code() tool.Tool {
	return tool.New(tool.Spec{Name: "code", Changes: true, Always: true, Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "changed"}, nil
	})
}

func TestAReplySteersTheChangeOfItsThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-56", "PLN-3", "REP-14")
	b := newBench(t, lookup(), code())
	b.trust("B0E2EAPP01")
	b.silentOn("nothing", 0)
	root := b.finished("first")
	is := func(what, source, user, kind string) {
		t.Helper()
		b.until(source, "done")
		if got := b.startedBy(source); len(got) != 1 || got[0].User != user || got[0].Kind != kind {
			t.Errorf("%s started %+v, want one of the kind %s", what, got, kind)
		}
		all := b.model.Requests()
		if may := all[len(all)-1].HasTool("code"); may != (kind == run.Steer) {
			t.Errorf("%s can change something: %v", what, may)
		}
	}
	is("a reply in a thread without a change", b.Say(rig.Colleague, root, "STUB_REPLY second"), rig.Colleague, run.Reply)
	b.steer(root)
	is("a reply of a colleague", b.Say(rig.Colleague, root, "let’s do option 1 STUB_REPLY third"), rig.Colleague, run.Steer)
	is("a reply to somebody else", b.Say(rig.Colleague, root, "<@"+rig.Requester+"> shall we? STUB_REPLY fourth"), rig.Colleague, run.Reply)
	is("a quoted name", b.Say(rig.Requester, root, "&gt; <@"+rig.Colleague+"> said so\nSTUB_REPLY fifth"), rig.Requester, run.Steer)
	is("a reply of an app", b.app("B0E2EAPP01", root, "STUB_REPLY sixth"), "B0E2EAPP01", run.Reply)
	b.Must(rig.Choose(t.Context(), b.Settings, rig.Channel, func(c *settings.Choices) { c.AutoReplies = false }))
	b.startsNothing(b.Say(rig.Colleague, root, "STUB_REPLY seventh"), "a reply where automatic replies are off")
	b.toldNothing()
}

func TestEverybodyCorrectsAChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-16", "CTL-35", "REP-5")
	b := newBench(t, lookup())
	b.trust("B0E2EAPP01")
	b.silentOn("lunch", 0)
	root := b.finished("first")
	b.steer(root)
	b.model.SetScript(inTurn(fakemodel.Tool("lookup", struct{}{}), fakemodel.Tool("lookup", struct{}{}), fakemodel.Text("second")))
	resume := b.model.Pause()
	working := b.Mention(rig.Requester, root, "show cents")
	b.requests(2)
	reply := b.Say(rig.Colleague, root, "no, whole euros")
	b.handled()
	mention := b.Mention(rig.Colleague, root, "and round up")
	own := b.Say(rig.Requester, root, "fine with me")
	remark := b.Say(rig.Colleague, root, "lunch at one?")
	b.handled()
	b.toldNothing()
	elsewhere := b.Say(rig.Colleague, root, "<@"+rig.Requester+"> is that right?")
	app := b.app("B0E2EAPP01", root, "build 7 failed")
	b.handled()
	if n := b.Count("select count(*) from corrections"); n != 3 {
		t.Errorf("%d corrections, want those of the colleague and that of the requester", n)
	}
	for ts, want := range map[string]bool{reply: true, mention: true, own: true, remark: false, elsewhere: false, app: false} {
		b.eyes(ts, want)
	}
	if got := b.startedBy(mention); len(got) != 0 {
		t.Errorf("the mention of a colleague started %+v", got)
	}
	resume()
	b.until(working, "done")
	text := b.model.Requests()[2].AllText()
	for _, want := range []string{fromColleague + "no, whole euros", fromColleague + "and round up", prefix + "\n\nfine with me"} {
		if !strings.Contains(text, want) {
			t.Errorf("the next step lacks %q", want)
		}
	}
}

func TestARunThatAColleagueCorrectedActsInNobodysName(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-41")
	b := newBench(t, lookup(), named())
	root := b.finished("first")
	b.steer(root)
	first, second := make(chan struct{}), make(chan struct{})
	t.Cleanup(sync.OnceFunc(func() { close(second) }))
	var step atomic.Int32
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		switch step.Add(1) {
		case 1:
			<-first
			return fakemodel.Tool("lookup", struct{}{})
		case 2:
			<-second
		}
		return fakemodel.Text("second")
	})
	working := b.Mention(rig.Requester, root, "show cents")
	b.requests(2)
	b.Say(rig.Colleague, root, "no, whole euros")
	rig.Eventually(t, "the correction", func() bool { return b.Count("select count(*) from corrections") == 1 })
	close(first)
	b.requests(3)
	b.stop()
	b.start(run.Standard)
	b.until(working, "done")
	all := b.model.Requests()
	if got := []bool{all[1].HasTool("named"), all[2].HasTool("named"), all[3].HasTool("named")}; len(all) != 4 || !slices.Equal(got, []bool{true, false, false}) {
		t.Errorf("%d requests; before the correction, after it and after a restart the run has the tool of its requester: %v", len(all), got)
	}
}

func TestACorrectionOfAnUnconfirmedPersonWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-30")
	b := newBench(t)
	root := b.finished("first")
	b.steer(root)
	resume := b.model.Pause()
	t.Cleanup(resume)
	b.Mention(rig.Requester, root, "STUB_REPLY second")
	b.requests(2)
	tried := b.unconfirmed()
	b.Mention(rig.Colleague, root, "whole euros")
	b.Say(rig.Colleague, root, "and round up")
	rig.Eventually(t, "the tries", func() bool { return tried.Load() >= 2 })
	b.never("somebody Slack does not confirm corrected the run", func() bool { return b.Count("select count(*) from corrections") != 0 })
}

func TestStopEndsTheSteering(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-53", "CTL-44")
	b := newBench(t)
	root := b.finished("first")
	b.steer(root)
	b.Say(rig.Colleague, root, "stop")
	b.Told(rig.Colleague, "Stopped.")
	if b.steered(root) {
		t.Error("the thread is still steerable")
	}
	after := b.Say(rig.Colleague, root, "STUB_REPLY second")
	b.until(after, "done")
	if got := b.startedBy(after); len(got) != 1 || got[0].Kind != run.Reply {
		t.Errorf("a reply after stop started %+v", got)
	}
	if n := len(b.Own(root)); n != 2 {
		t.Errorf("%d posts: the thread was told of a stop that ended nothing", n)
	}
	b.Mention(rig.Requester, root, "stop")
	b.Told(rig.Requester, "There’s nothing here to stop.")
}

func TestATryAfterTheSteeringOnlyReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-56")
	for name, still := range map[string]bool{"still steerable": true, "not any more": false} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, code())
			root := b.finished("first")
			b.steer(root)
			source := b.Say(rig.Requester, root, "STUB_LENGTH")
			b.until(source, "done")
			if !still {
				_, err := b.DB.Exec(t.Context(), "update conversations set steered = false")
				b.Must(err)
			}
			before := len(b.model.Requests())
			b.Say(rig.Requester, root, "retry")
			if got := b.requests(before + 1)[before].HasTool("code"); got != still {
				t.Errorf("the next try can change something: %v", got)
			}
		})
	}
}

func TestAnAnswerToASteeringReplyIsTriedAgainReadOnly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FBK-11", "PLN-40")
	b := newBench(t, code())
	root := b.finished("first")
	b.steer(root)
	b.until(b.Say(rig.Requester, root, "STUB_REPLY second"), "done")
	before := len(b.model.Requests())
	offer := b.offered(rig.Requester, b.Posted(root, "second"), settings.Reasons[0].Key, "")
	b.take(rig.Requester, offer, offer.Buttons()[0].Text)
	if b.requests(before + 1)[before].HasTool("code") {
		t.Error("another try of the answer to a reply can change something")
	}
}

func (b *bench) openly(options ...string) (root string, question fakeslack.Message) {
	b.T.Helper()
	root = b.finished("first")
	b.steer(root)
	b.model.SetScript(ask(options...))
	source := b.Mention(rig.Requester, root, "deploy?")
	question = b.Posted(root, "Which environment?")
	b.until(source, "waiting")
	return root, question
}

func TestEverybodyAnswersAQuestionAboutTheChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-50", "CTL-51", "CTL-13", "REP-6")
	by := "<@" + rig.Colleague + "> answered: "
	for name, c := range map[string]struct {
		give func(b *bench, root string, q fakeslack.Message)
		want string
	}{
		"a press": {func(b *bench, _ string, q fakeslack.Message) { b.Press(rig.Colleague, q, "staging") }, by + "staging"},
		"a reply": {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "the second one") }, by + "the second one"},
		"a person": {func(b *bench, root string, _ fakeslack.Message) {
			b.Say(rig.Colleague, root, "ask <@"+rig.Requester+">")
		}, by + "ask <@" + rig.Requester + ">"},
		"a word":     {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "Retry") }, by + "Retry"},
		"continue":   {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "continue staging") }, by + "staging"},
		"no meaning": {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "lunch?") }, ""},
		"no choice":  {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "cancel") }, ""},
		"an app": {func(b *bench, root string, _ fakeslack.Message) {
			b.app("B0E2EAPP01", root, "staging")
			b.app("B0E2EAPP01", root, "<@"+fakeslack.BotUser+"> continue staging")
		}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.trust("B0E2EAPP01")
			b.silentOn("lunch", 0)
			root, question := b.openly("staging", "retry")
			c.give(b, root, question)
			if c.want != "" {
				b.Posted(root, "RESULT", c.want)
				b.toldNothing()
				return
			}
			b.handled()
			if n := b.Count("select count(*) from questions where answer is null"); n != 1 {
				t.Error("the question is answered")
			}
			b.toldNothing()
		})
	}
}

func TestAnAnswerOfAColleagueThatComesTooLateOrTooEarly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-51", "CTL-33")
	const waits, faster = "A question is waiting in this thread.", "Somebody answered this question before your reply counted"
	t.Run("somebody was faster", func(t *testing.T) {
		b := newBench(t)
		root, question := b.openly("staging", "production")
		decide := b.undecidedOn("the second")
		late := b.Say(rig.Colleague, root, "the second")
		b.decisions(1)
		b.Press(rig.Requester, question, "staging")
		b.Posted(root, "RESULT", "User answered: staging")
		decide()
		b.Told(rig.Colleague, faster)
		b.startsNothing(late, "an answer that came too late")
		if n := b.Count("select count(*) from corrections"); n != 0 {
			t.Errorf("%d corrections", n)
		}
	})
	t.Run("the request was stopped", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly()
		decide := b.undecidedOn("the second")
		late := b.Say(rig.Colleague, root, "the second")
		b.decisions(1)
		_, err := b.DB.Exec(t.Context(), "update runs set state = 'done', outcome = 'canceled' where state = 'waiting'")
		b.Must(err)
		decide()
		b.handled()
		b.startsNothing(late, "an answer to a request that was stopped")
		b.toldNothing()
	})
	t.Run("written before the question", func(t *testing.T) {
		b := newBench(t)
		root := b.finished("first")
		b.steer(root)
		resume := b.model.Pause()
		b.model.SetScript(ask("staging", "production"))
		source := b.Mention(rig.Requester, root, "deploy?")
		b.requests(2)
		decide := b.undecidedOn("the second")
		b.Say(rig.Colleague, root, "the second")
		b.decisions(1)
		resume()
		b.until(source, "waiting")
		decide()
		b.Told(rig.Colleague, waits)
		if b.state(source) != "waiting" || b.Count("select count(*) from corrections") != 0 {
			t.Error("a reply from before the question had an effect")
		}
	})
	t.Run("before Slack showed the question", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly()
		_, err := b.DB.Exec(t.Context(), "update questions set message_ts = ''")
		b.Must(err)
		b.Say(rig.Colleague, root, "staging")
		b.Told(rig.Colleague, waits)
	})
	t.Run("with a file", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly()
		b.Slack.Send(fakeslack.Draft{User: rig.Colleague, Channel: rig.Channel, Thread: root, Text: "this one", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
		b.Told(rig.Colleague, waits)
	})
	t.Run("two at once", func(t *testing.T) {
		b := newBench(t)
		root, question := b.openly("staging", "production")
		done := make(chan struct{})
		go func() { defer close(done); b.Press(rig.Colleague, question, "staging") }()
		b.Press(rig.Requester, question, "production")
		<-done
		b.Posted(root, "RESULT", "answered: ")
		b.handled()
		if n := b.Count("select count(*) from questions where answer is not null"); n != 1 || len(b.Own(root)) != 3 {
			t.Errorf("%d answers and %d posts", n, len(b.Own(root)))
		}
	})
}

func TestWhoseQuestionIsOpenToEverybody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-50", "CTL-13")
	b := newBench(t)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if len(r.Messages) > 1 {
			return ask()(r)
		}
		return fakemodel.Tool("ask_user", map[string]any{"question": "Which?", "options": []map[string]string{{"label": "one"}}, "aboutChange": true})
	})
	root := b.Mention(rig.Requester, "", "go")
	b.Posted(root, "RESULT", "aboutChange")
	if strings.Contains(string(b.model.Requests()[0].Raw), "aboutChange\":{") {
		t.Error("a run that cannot change code is offered a question for everybody")
	}
}
