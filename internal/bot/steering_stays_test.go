package bot_test

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func (b *bench) upload(who, root, text string) string {
	return b.Slack.Send(fakeslack.Draft{User: who, Channel: rig.Channel, Thread: root, Text: text, Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
}

func (b *bench) corrected(want int) {
	b.T.Helper()
	if n := b.Count("select count(*) from corrections"); n != want {
		b.T.Errorf("%d corrections, want %d", n, want)
	}
}

func (b *bench) building() (root, working string, resume func()) {
	b.T.Helper()
	root = b.finished("first")
	b.steer(root)
	resume = b.model.Pause()
	b.T.Cleanup(resume)
	working = b.Mention(rig.Requester, root, "STUB_REPLY second")
	b.requests(2)
	return root, working, resume
}

func TestWhoControlsAChangeThatEverybodySteers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-5", "ACC-1", "REP-4", "CTL-19")
	b := newBench(t)
	root, working, resume := b.building()
	b.Say(rig.Colleague, root, "cancel")
	b.Say(rig.Outsider, root, "stop")
	b.Say(rig.Outsider, root, "whole euros")
	b.Mention(rig.Outsider, root, "whole euros")
	b.startsNothing(b.upload(rig.Colleague, root, ""), "a file of a colleague")
	b.handled()
	if b.state(working) != "working" || !b.steered(root) {
		t.Error("somebody without the right ended the request")
	}
	b.corrected(0)
	b.toldNothing()
	both := b.upload(rig.Colleague, root, "like this STUB_REPLY third")
	b.until(both, "queued")
	resume()
	b.Posted(root, "third")
	b.corrected(0)
	if got := b.startedBy(both); len(got) != 1 || got[0].Kind != run.Steer || got[0].User != rig.Colleague {
		t.Errorf("a message with a file started %+v", got)
	}
}

func TestAMutedThreadStaysSilentWhileItIsSteerable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-56", "REP-4", "CTL-51")
	b := newBench(t)
	root, _ := b.openly("staging")
	_, err := b.DB.Exec(t.Context(), "update conversations set muted = true")
	b.Must(err)
	b.startsNothing(b.Say(rig.Colleague, root, "staging"), "an answer of a colleague in a muted thread")
	_, err = b.DB.Exec(t.Context(), "update runs set state = 'done' where state = 'waiting'")
	b.Must(err)
	b.startsNothing(b.Say(rig.Colleague, root, "round down"), "a reply in a muted thread")
	b.toldNothing()
	if n := len(b.model.Decisions()); n != 0 {
		t.Errorf("a model decided %d times", n)
	}
}

func TestWithoutAVerdictNobodySteers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-23", "ACC-7")
	silent := func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 500} }
	t.Run("a change", func(t *testing.T) {
		b := newBench(t)
		b.model.Judge(silent)
		root, working, resume := b.building()
		b.startsNothing(b.Say(rig.Colleague, root, "whole euros"), "a reply without a verdict")
		b.corrected(0)
		resume()
		b.until(working, "done")
		b.startsNothing(b.Say(rig.Colleague, root, "whole euros"), "a reply without a verdict after the answer")
		b.toldNothing()
	})
	t.Run("a question", func(t *testing.T) {
		b := newBench(t)
		b.model.Judge(silent)
		root, _ := b.openly("staging")
		b.startsNothing(b.Say(rig.Colleague, root, "staging"), "an answer without a verdict")
		if b.Count("select count(*) from questions where answer is not null") != 0 {
			t.Error("the question is answered")
		}
		b.toldNothing()
	})
	t.Run("an answer of somebody unconfirmed", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly("staging")
		tried := b.unconfirmed()
		b.Say(rig.Colleague, root, "staging")
		rig.Eventually(t, "the tries", func() bool { return tried.Load() >= 2 })
		b.never("somebody Slack does not confirm answered", func() bool { return b.Count("select count(*) from questions where answer is not null") != 0 })
	})
}

func TestAQuestionOfASteerableThreadEndsLikeAnyOther(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-14", "CTL-28", "CTL-50")
	t.Run("with the mention of a colleague", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly("staging")
		b.Mention(rig.Colleague, root, "something else")
		b.Posted(root, "RESULT", "Nobody answered this question. A new request in the thread took its place.")
		b.corrected(0)
	})
	t.Run("when the requester has left", func(t *testing.T) {
		b := newBench(t)
		root, _ := b.openly("staging")
		b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
		b.Clock.Advance(2 * time.Minute)
		before := len(b.model.Requests())
		b.Say(rig.Colleague, root, "staging")
		rig.Eventually(t, "the end of the request", func() bool { return b.Count("select count(*) from runs where state <> 'done'") == 0 })
		if posts, asked := len(b.Own(root)), len(b.model.Requests()); posts != 2 || asked != before {
			t.Errorf("%d posts and %d requests to the model after the access was lost", posts, asked)
		}
	})
}

func TestARequestThatSteersKeepsItsPlace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-15", "REP-16")
	t.Run("when a mention comes", func(t *testing.T) {
		b := newBench(t)
		root := b.finished("first")
		b.steer(root)
		resume := b.model.Pause()
		reply := b.Say(rig.Colleague, root, "STUB_REPLY second")
		b.requests(2)
		b.Mention(rig.Requester, root, "round up")
		b.handled()
		b.corrected(1)
		resume()
		b.until(reply, "done")
		if got := b.startedBy(reply); got[0].Outcome != "answer" {
			t.Errorf("the run: %+v", got)
		}
	})
	t.Run("when many work that nobody asked for", func(t *testing.T) {
		b := newBench(t)
		b.answersNewMessages("")
		root := b.finished("first")
		b.steer(root)
		held := make(chan struct{})
		release := sync.OnceFunc(func() { close(held) })
		t.Cleanup(release)
		b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if strings.Contains(r.AllText(), "wait") {
				<-held
			}
			return nil
		})
		for i := range 8 {
			b.Say(rig.Colleague, "", fmt.Sprintf("wait %d", i))
		}
		b.requests(9)
		b.Say(rig.Colleague, root, "STUB_REPLY at once")
		b.Posted(root, "at once")
	})
}

func TestTheFirstStoredAnswerCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-52")
	b := newBench(t)
	root, _ := b.openly("staging", "production")
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
		thread, err := run.Lock(t.Context(), tx, b.Ask(rig.Requester, root, ""))
		if err != nil {
			return err
		}
		asked := thread.Asked()
		first, err := thread.Answer(t.Context(), asked, "", tool.Answer{By: rig.Colleague, Text: "staging"})
		if err != nil {
			return err
		}
		second, err := thread.Answer(t.Context(), asked, "", tool.Answer{By: rig.Requester, Text: "production"})
		if !first || second {
			t.Errorf("the first answer is taken: %v, the second: %v", first, second)
		}
		return err
	}))
	if b.Count("select count(*) from questions where answer->>'by' = $1", rig.Colleague) != 1 {
		t.Error("a later answer took the place of the first")
	}
}

func TestAnAppAnswersNoQuestionThatIsOpenToEverybody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-53", "CTL-14")
	const app = "B0E2EAPP01"
	lumi := "<@" + fakeslack.BotUser + "> "
	for name, c := range map[string]struct {
		ends func(b *bench, root string, q fakeslack.Message)
		want string
	}{
		"a press of a person": {func(b *bench, _ string, q fakeslack.Message) { b.Press(rig.Colleague, q, "staging") }, "<@" + rig.Colleague + "> answered: staging"},
		"a reply of a person": {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "the first") }, "<@" + rig.Colleague + "> answered: the first"},
		"stop":                {func(b *bench, root string, _ fakeslack.Message) { b.Say(rig.Colleague, root, "stop") }, "Stopped by <@" + rig.Colleague + ">."},
		"its next mention":    {func(b *bench, root string, _ fakeslack.Message) { b.app(app, root, lumi+"build 8 failed") }, "Nobody answered this question."},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.trust(app)
			root := b.finished("first")
			b.steer(root)
			b.model.SetScript(ask("staging", "production"))
			source := b.app(app, root, lumi+"build 7 failed")
			question := b.Posted(root, "Which environment?")
			b.until(source, "waiting")
			for _, text := range []string{lumi + "continue staging", "continue staging", lumi + "retry", "staging"} {
				b.app(app, root, text)
				b.handled()
				if b.state(source) != "waiting" || b.Count("select count(*) from questions where answer is not null") != 0 {
					t.Fatalf("the app answered its question with %q", text)
				}
			}
			b.toldNothing()
			c.ends(b, root, question)
			b.Posted(root, c.want)
			b.until(source, "done")
		})
	}
}

func TestWordsThatControlAndAreTheTextOfAButton(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-51", "CTL-3", "CTL-2")
	for name, c := range map[string]struct {
		who, word, want string
		answers         bool
	}{
		"stop of a colleague":     {rig.Colleague, "stop", "Stopped by <@" + rig.Colleague + ">.", false},
		"stop of the requester":   {rig.Requester, "stop", "Stopped by <@" + rig.Requester + ">.", false},
		"cancel of a colleague":   {rig.Colleague, "cancel", "<@" + rig.Colleague + "> answered: cancel", true},
		"cancel of the requester": {rig.Requester, "cancel", "Stopped.", false},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			root, _ := b.openly("stop", "cancel")
			b.Say(c.who, root, c.word)
			b.Posted(root, c.want)
			b.handled()
			if got := b.Count("select count(*) from questions where answer is not null") == 1; got != c.answers {
				t.Errorf("%q counts as an answer: %v, want %v", c.word, got, c.answers)
			}
		})
	}
}

func TestACorrectionSurvivesACrashBeforeTheNextStep(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-16", "CTL-41")
	b := newBench(t, named())
	root, working, resume := b.building()
	b.Say(rig.Colleague, root, "no, whole euros")
	rig.Eventually(t, "the correction", func() bool { return b.Count("select count(*) from corrections") == 1 })
	b.stop()
	before := len(b.model.Requests())
	resume()
	b.start(run.Standard)
	b.until(working, "done")
	all := b.model.Requests()
	if last := all[len(all)-1]; len(all) <= before || !strings.Contains(last.AllText(), "no, whole euros") || last.HasTool("named") {
		t.Errorf("after the crash the model reads %s", last.AllText())
	}
	if b.Count("select count(*) from corrections where read") != 1 {
		t.Error("the correction is not marked as read")
	}
}
