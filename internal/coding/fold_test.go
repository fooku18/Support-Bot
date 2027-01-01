//go:build linux

package coding_test

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

const confirmedLine = "✓ Plan confirmed by <@" + rig.Requester + ">: Show prices with two decimals."

func (w *followed) folds() {
	w.T.Helper()
	w.Must(w.engine.Fold(w.T.Context()))
}

func (w *followed) lines() (out []string) {
	for _, m := range w.Own(w.root) {
		if rig.Labels(m.Buttons()) == "Details" {
			out = append(out, m.Text)
		}
	}
	return out
}

func (w *followed) folded(want ...string) {
	w.T.Helper()
	if got := w.lines(); strings.Join(got, "\n") != strings.Join(want, "\n") {
		w.T.Errorf("folded are\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestOnlyTheNewestResultStaysOpen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-1", "FLD-2", "FLD-5", "FLD-7", "FLD-14", "FBK-1", "WCH-45")
	w := newFollowed(t)
	first := w.Posted(w.root, "published it")
	w.folds()
	w.folded(confirmedLine)
	w.publishesAgain("published it again")
	second := w.newestAnswer()
	w.folds()
	w.folded(confirmedLine, "Replaced: published it")
	w.publishesAgain("published it for good")
	third := w.newestAnswer()
	w.folds()
	folded := []string{confirmedLine, "Replaced: published it", "Replaced: published it again"}
	w.folded(folded...)
	for _, status := range []string{"running", "success"} {
		w.has(status)
		w.look(time.Minute)
		w.folds()
		w.folded(folded...)
		w.standsAt(third.TS)
	}
	w.accepts()
	w.folded(folded...)
	if now := w.shows("ready for review"); !strings.Contains(rig.Labels(now.Buttons()), "Helpful") {
		t.Errorf("the newest result has the buttons %s", rig.Labels(now.Buttons()))
	}
	for _, old := range []fakeslack.Message{first, second} {
		now, _ := w.Slack.Message(rig.Channel, old.TS)
		if len(blocksOf(now)) != 1 || strings.Contains(string(now.Blocks), "Merge request") {
			t.Errorf("a folded result shows %s", now.Blocks)
		}
	}
}

func TestAPlanFoldsWithTheAnswerNotAtThePress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-2", "FLD-5")
	b := newBench(t)
	b.free = false
	b.exec("delete from conversations")
	w := &followed{flow: flowOn(b, nil), app: b.hub.Project("group/app"), pipeline: 700}
	hold, release := w.gate()
	w.planFirst = true
	w.says(planner(func(q asked) move {
		<-hold
		return written(q)
	}))
	w.root = w.Mention(rig.Requester, "", "show cents in group/app")
	w.Press(rig.Requester, w.Posted(w.root, "Show prices"), "Change")
	w.Press(rig.Requester, w.Posted(w.root, "It rounds half up."), "Build it")
	rig.Eventually(t, "the work after the press", func() bool { return w.newest().has("write_file") })
	w.folds()
	w.folded()
	release()
	w.Posted(w.root, "changed")
	w.quiet(w.root)
	w.folds()
	w.folded("Plan changed: Show prices with two decimals.", confirmedLine)
}

func TestAResultForTwoMergeRequestsWaitsForBoth(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-1", "WCH-45")
	w := newFollowed(t)
	first := w.Posted(w.root, "published it")
	w.twice()
	w.folds()
	w.publishesAgain("published it again")
	w.look(0)
	w.folds()
	w.folded(confirmedLine)
	now, _ := w.Slack.Message(rig.Channel, first.TS)
	w.contains(rig.Labels(now.Buttons()), "Open MR", "Helpful")
	w.contains(stateOf(now, "group/api"), "Merge request group/api!1: ")
	w.says(func(asked) move {
		w.exec("update publications set sending = false, run_id = (select id from runs where state = 'working') where project = 'group/api'")
		return says(result("published the other one"))
	})
	w.Mention(rig.Requester, w.root, "and the other one?")
	w.Posted(w.root, "published the other one")
	w.quiet(w.root)
	w.folds()
	w.folded(confirmedLine, "Replaced: published it")
}

func TestOnlyAnAnswerInTheThreadFolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-4")
	for name, second := range map[string]func(w *followed){
		"stopped": func(w *followed) {
			hold, release := w.gate()
			w.says(func(q asked) move {
				if strings.HasPrefix(q.last, "Published ") {
					<-hold
				}
				return w.publisher("Round prices")(q)
			})
			w.Mention(rig.Requester, w.root, "one more thing")
			rig.Eventually(t, "the second publication", func() bool { return len(strings.Fields(w.git())) == 2 })
			w.ends("stop")
			release()
		},
		"failed": func(w *followed) {
			w.says(func(q asked) move {
				if strings.HasPrefix(q.last, "Published ") {
					panic("the model went away")
				}
				return w.publisher("Round prices")(q)
			})
			w.again("one more thing", 2)
			w.Posted(w.root, "Something went wrong")
		},
		"withheld": func(w *followed) {
			w.says(func(q asked) move {
				if strings.HasPrefix(q.last, "Published ") {
					w.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
					w.Clock.Advance(time.Hour)
				}
				return w.publisher("Round prices")(q)
			})
			w.again("one more thing", 2)
			if n := w.count("runs where outcome = 'withheld'"); n != 1 {
				t.Errorf("%d runs are withheld", n)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.folds()
			second(w)
			w.quiet(w.root)
			w.folds()
			w.folded(confirmedLine)
			if n := w.count("folds"); n != 1 {
				t.Errorf("%d messages are to fold", n)
			}
		})
	}
	t.Run("a comment on GitLab", func(t *testing.T) {
		t.Parallel()
		w := newAsked(t)
		w.folds()
		discussion, _ := w.comment("", "@lumi-bot please round up", nil)
		w.look(0)
		w.look(time.Minute)
		w.published(2)
		w.answered(discussion, "published it")
		if n := w.count("runs where kind = 'comment' and outcome = 'answer'"); n != 1 {
			t.Fatalf("%d comments are answered", n)
		}
		w.folds()
		w.folded(confirmedLine)
	})
}

func TestNoticesFoldOnceTryAgainGotItsAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-3", "FLD-5")
	w := newFollowed(t)
	w.folds()
	w.during(func() { w.Mention(rig.Requester, w.root, "never mind") }, func() { w.ends("stop") })
	w.says(func(asked) move { return says("") })
	w.Mention(rig.Requester, w.root, "one more thing")
	const notice = "I stopped before writing an answer."
	for n := 1; n <= 2; n++ {
		rig.Eventually(t, "the notice", func() bool { return w.count("runs where outcome in ('stopped', 'failed')") == n })
		w.quiet(w.root)
		w.folds()
		w.folded(confirmedLine)
		if n == 2 {
			w.says(func(asked) move { return says("It works.") })
		}
		all := w.Own(w.root)
		w.contains(all[len(all)-1].Plain(), notice)
		w.Press(rig.Requester, all[len(all)-1], "Try again")
	}
	w.Posted(w.root, "It works.")
	w.quiet(w.root)
	w.folds()
	w.folded(confirmedLine, "Stopped, then tried again", "Stopped, then tried again")
	w.Posted(w.root, "published it")
}
