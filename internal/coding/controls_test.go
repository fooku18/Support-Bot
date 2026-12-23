//go:build linux

package coding_test

import (
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

const (
	activeNote  = "A run is active in this thread. Mention me to add to it, or reply `stop` to stop it."
	watchedNote = "A run is active in this thread. Mention me to add to it, or reply `stop` to stop it and its CI watch."
)

func (w *followed) note(want string) {
	w.T.Helper()
	before := len(w.Slack.Ephemerals(rig.Requester))
	w.reply(rig.Requester, w.root, "looks good so far")
	rig.Eventually(w.T, "a private note", func() bool { return len(w.Slack.Ephemerals(rig.Requester)) > before })
	if got := w.Slack.Ephemerals(rig.Requester)[before].Plain(); got != want {
		w.T.Errorf("the note says %q, want %q", got, want)
	}
}

func (w *followed) during(begin func(), then func()) {
	w.T.Helper()
	hold, release := w.gate()
	w.says(func(asked) move { <-hold; return says("late") })
	begin()
	rig.Eventually(w.T, "a request at work", func() bool { return w.count("runs where state = 'working' and model <> ''") == 1 })
	then()
	release()
	w.quiet(w.root)
}

func (w *followed) ends(word string) {
	w.T.Helper()
	before := w.count("runs where outcome = 'canceled'")
	w.mention(rig.Requester, w.root, word)
	rig.Eventually(w.T, "the end of the request", func() bool { return w.count("runs where outcome = 'canceled'") == before+1 })
}

func TestCancelEndsOnlyTheRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-37")
	w := newFollowed(t)
	w.during(func() {
		w.has("failed", failing(21, "test"))
		w.stored()
		w.Must(w.pass())
	}, func() {
		w.note(watchedNote)
		w.ends("cancel")
	})
	w.says(planner(w.publisher("Round prices")))
	w.has("failed", failing(22, "test"))
	w.look(5 * time.Minute)
	w.published(2)
	w.during(func() { w.mention(rig.Requester, w.root, "one more thing") }, func() { w.ends("cancel") })
	w.has("failed", failing(23, "test"))
	w.look(5 * time.Minute)
	w.shows("pipeline failed")
	if got := w.news(); len(got) == 0 || !strings.Contains(got[len(got)-1], "the plan of this thread is no longer in force. A person must act") {
		t.Errorf("the thread was told %q", got)
	}
	w.during(func() { w.mention(rig.Requester, w.root, "and another") }, func() { w.ends("stop") })
	w.during(func() { w.mention(rig.Requester, w.root, "and a last one") }, func() { w.note(activeNote) })
}

func TestStopCountsForWhatWasJustPublished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-21")
	for _, before := range []string{"success", "running"} {
		t.Run(before, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.has(before)
			w.look(0)
			hold, release := w.gate()
			publish := w.publisher("Round prices")
			w.says(func(q asked) move {
				if strings.HasPrefix(q.last, "Published ") {
					<-hold
				}
				return publish(q)
			})
			w.mention(rig.Requester, w.root, "one more thing")
			rig.Eventually(t, "the second publication", func() bool { return len(strings.Fields(w.git())) == 2 })
			w.note(watchedNote)
			w.ends("stop")
			release()
			w.quiet(w.root)
			w.has("failed", failing(21, "test"))
			w.look(time.Minute)
			w.look(5 * time.Minute)
			if n := w.runs("repair"); n != 0 {
				t.Errorf("%d repairs after `stop`", n)
			}
			w.once("`stop` ended the repairs of this thread")
		})
	}
}

func (w *followed) pushing(begin func()) (goOn func()) {
	w.T.Helper()
	hold, release := w.gate()
	pushed := make(chan struct{}, 1)
	w.forge.git.SetLost(func(done bool) bool {
		if done {
			pushed <- struct{}{}
			<-hold
		}
		return false
	})
	begin()
	<-pushed
	return func() {
		w.forge.git.SetLost(nil)
		release()
	}
}

func TestStopCountsForWhatIsOnItsWay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-21")
	for kind, begin := range map[string]func(w *followed){
		"a comment": func(w *followed) { w.comment("", "@lumi-bot please round up", nil) },
		"a repair":  func(w *followed) { w.has("failed", failing(21, "test")) },
	} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			w := newAsked(t)
			goOn := w.pushing(func() {
				begin(w)
				w.stored()
				w.Clock.Advance(5 * time.Minute)
				w.Must(w.pass())
			})
			before := w.runs("repair")
			w.ends("stop")
			goOn()
			w.quiet(w.root)
			w.has("failed", failing(22, "test"))
			w.look(5 * time.Minute)
			w.look(5 * time.Minute)
			w.published(2)
			if n := w.runs("repair"); n != before {
				t.Errorf("%d repairs after `stop`", n-before)
			}
			w.once("`stop` ended the repairs of this thread")
		})
	}
}

func TestStopLeavesTheDraft(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-40")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	w.mention(rig.Requester, w.root, "stop")
	w.told(rig.Requester, "Stopped.")
	w.becomes("success")
	w.look(time.Minute)
	w.look(5 * time.Minute)
	w.shows("draft, pipeline passed", "It stays a draft, because `stop` ended my work on it.")
	if w.request()["draft"] != true || w.puts() != 0 {
		t.Error("the bot ended the draft after `stop`")
	}
	w.silent()
	w.says(planner(w.publisher("Round prices")))
	w.again("one more thing", 2)
	w.has("success")
	w.look(time.Minute)
	w.shows("ready for review, pipeline passed", "It is ready for review now.")
}

func TestNoWatchIsNamedWithoutPipelines(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-37")
	w := newFollowed(t)
	w.look(3 * time.Minute)
	w.shows("ready for review")
	w.during(func() { w.mention(rig.Requester, w.root, "one more thing") }, func() { w.note(activeNote) })
}

func TestAFreshConversationKeepsTheMergeRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-38", "WCH-41")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	before := w.shows("pipeline running").TS
	w.again("and round half even", 2)
	w.command(rig.Requester, "!restart", "Restarted by")
	w.has("failed", failing(21, "test"))
	w.look(time.Minute)
	w.published(3)
	w.contains(w.begun().all(), "show cents", "and round half even")
	w.has("success")
	w.look(time.Minute)
	if after := w.shows("pipeline passed").TS; after != before {
		t.Error("a second status message was posted")
	}
}

func TestAForkFollowsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-39")
	w := newFollowed(t)
	w.says(func(asked) move { return says("in the new thread") })
	w.mention(rig.Requester, w.root, "!fork go on with the cart")
	var fork string
	rig.Eventually(t, "the new thread", func() bool {
		all := w.Slack.Channel(rig.Channel)
		i := slices.IndexFunc(all, func(m fakeslack.Message) bool { return m.FromApp() && m.ThreadTS == "" })
		if i < 0 {
			return false
		}
		fork = all[i].TS
		return true
	})
	w.posted(fork, "in the new thread")
	w.quiet(fork)
	w.mention(rig.Requester, fork, "watch !1")
	w.contains(w.posted(fork, "!1").Plain(), "This thread has no open merge request !1.")
	w.has("manual")
	w.look(5 * time.Minute)
	w.once("waits for a manual job")
	if n := len(w.Own(fork)); n != 3 {
		t.Errorf("the new thread has %d posts, want its first message and two answers", n)
	}
}

func TestACommentIsAnsweredInAMutedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MEN-22")
	w := newAsked(t)
	w.command(rig.Colleague, "!mute", "Muted in this thread by")
	posts := len(w.Own(w.root))
	thread, _ := w.comment("", "@lumi-bot please round up", nil)
	w.look(time.Minute)
	w.look(time.Minute)
	w.answered(thread, "published it", "Pushed ")
	w.published(2)
	w.shows("Replied to a GitLab comment by `@reviewer`.")
	if now := len(w.Own(w.root)); now != posts {
		t.Errorf("%d posts in the muted thread, want %d", now, posts)
	}
	if w.count("conversations where muted") != 1 {
		t.Error("the thread is no longer muted")
	}
}
