//go:build linux

package coding_test

import (
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func newRead(t *testing.T) *followed {
	t.Helper()
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	return w
}

func (w *followed) command(user, text, answer string) {
	w.T.Helper()
	before, posts := len(w.requests()), len(w.Own(w.root))
	w.mention(user, w.root, text)
	rig.Eventually(w.T, "an answer to "+text, func() bool { return len(w.Own(w.root)) > posts })
	w.quiet(w.root)
	w.contains(bare(w.Own(w.root)[posts]), answer)
	if len(w.requests()) != before {
		w.T.Errorf("%s started a request", text)
	}
}

func (w *followed) comment(discussion, body string, edit object) (string, int) {
	return w.hub.Say(w.app, 1, 2, discussion, body, fakegitlab.Object(edit))
}

const watchesNow = "New GitLab comments on the merge request group/app!1 come to this thread, in batches. Mention me with `stop watching !1` to end that."

func TestSwitchingTheCommentsOnAndOff(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-23")
	w := newRead(t)
	w.command(rig.Requester, "watch !7", "This thread has no open merge request !7.")
	w.command(rig.Requester, "stop watching", "New GitLab comments do not come to this thread, so there is nothing to end.")
	w.command(rig.Colleague, "watch !1", watchesNow)
	w.comment("", "Rename it?", nil)
	w.look(0)
	w.look(4 * time.Minute)
	w.once("New comments on the merge request group/app!1:", "@reviewer: Rename it?")
	w.command(rig.Requester, "stop watching !1", "New GitLab comments no longer come to this thread: group/app!1.")
	w.comment("", "And this?", nil)
	w.look(5 * time.Minute)
	w.look(5 * time.Minute)
	if got := w.news(); len(got) != 1 {
		t.Errorf("comments come after the end of the watch: %q", got)
	}
	w.says(func(q asked) move {
		if q.step == 0 {
			return move{tool: "ask_user", in: object{"question": "Which currency?"}}
		}
		return says("got " + q.last)
	})
	w.mention(rig.Requester, w.root, "one more thing")
	w.posted(w.root, "Which currency?")
	w.waits(w.root)
	w.command(rig.Requester, "watch !1", watchesNow)
	w.waits(w.root)
	w.command(rig.Requester, "stop watching", "no longer come to this thread: group/app!1.")
	w.reply(rig.Requester, w.root, "euro")
	w.posted(w.root, "got ", "euro")
}

func TestCommentsComeTogether(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-24", "WCH-30")
	w := newRead(t)
	w.command(rig.Requester, "watch !1", watchesNow)
	at := object{"position": fakegitlab.Object{"position_type": "text", "new_path": "price.go", "old_path": "price.go", "new_line": 7}}
	thread, note := w.comment("", "First <!here> <@U0E2EP0001> [click](https://example.com) *x*\nsecond line", at)
	w.look(time.Minute)
	w.comment("", strings.Repeat("long ", 100), nil)
	w.look(2 * time.Minute)
	w.comment(thread, "An answer", nil)
	w.look(2 * time.Minute)
	w.look(time.Minute)
	w.silent()
	w.look(2 * time.Minute)
	w.once("New comments on the merge request group/app!1:\n\nprice.go:7\n- @reviewer: First ", " second line\n- @reviewer: An answer\n\nComment\n- @reviewer: long long ", "…")
	text := w.news()[0]
	if strings.Contains(text, "<!here>") || strings.Contains(text, "<@U") || strings.Contains(text, "[click](") || strings.Contains(text, " *x*") || len(text) > 900 {
		t.Errorf("a comment looks like more than text: %s", text)
	}
	for _, m := range w.Own(w.root) {
		if strings.Contains(m.Text, "New comments") && !strings.Contains(m.Text, fmt.Sprintf("(https://gitlab.example.com/group/app/-/merge_requests/1#note_%d)", note)) {
			t.Errorf("no link to the comment: %s", m.Text)
		}
	}
	for i := range 9 {
		w.comment("", fmt.Sprintf("Steady %d", i), nil)
		w.look(2 * time.Minute)
	}
	if got := w.news(); len(got) != 2 || !strings.Contains(got[1], "Steady 0") {
		t.Errorf("a steady flow of comments is held back: %q", got)
	}
}

func TestManyCommentsAreCounted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-24")
	w := newRead(t)
	w.command(rig.Requester, "watch !1", watchesNow)
	for i := range 23 {
		w.comment("", fmt.Sprintf("Remark %d.", i), nil)
	}
	w.look(0)
	w.look(3 * time.Minute)
	w.once("Remark 19.", "… and 3 more comments on GitLab.")
	if strings.Contains(w.news()[0], "Remark 20.") {
		t.Error("more than 20 comments are shown")
	}
}

func TestWhichCommentsAreNew(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-25")
	w := newRead(t)
	resolvable := object{"resolvable": true, "resolved": false}
	before, old := w.comment("", "From before the watch", resolvable)
	settled, _ := w.comment("", "Settled long ago", object{"resolvable": true, "resolved": true})
	time.Sleep(20 * time.Millisecond)
	w.command(rig.Requester, "watch !1", watchesNow)
	w.look(0)
	_ = before
	w.comment("", "Between us", object{"internal": true})
	w.comment("", "changed the milestone", object{"system": true})
	w.comment("", "My own", object{"author": fakegitlab.Person(fakegitlab.Bot, "lumi-bot")})
	w.comment("", "@lumi-bot please fix it", nil)
	w.comment("", "Already fine", object{"resolvable": true, "resolved": true})
	_, gone := w.comment("", "Never mind", nil)
	_, draft := w.comment("", "First version", nil)
	w.look(time.Minute)
	w.hub.EditNote(w.app, 1, gone, nil)
	w.hub.EditNote(w.app, 1, draft, fakegitlab.Object{"body": "Final version"})
	w.hub.EditNote(w.app, 1, old, fakegitlab.Object{"body": "Changed after all"})
	for _, n := range w.hub.Discussion(w.app, 1, settled) {
		w.hub.EditNote(w.app, 1, n["id"].(int), fakegitlab.Object{"resolved": false})
	}
	w.look(time.Minute)
	w.look(3 * time.Minute)
	w.once("Final version", "@reviewer (edited): Changed after all", "@reviewer (reopened): Settled long ago")
	for _, never := range []string{"From before", "Between us", "milestone", "My own", "please fix", "Already fine", "Never mind", "First version"} {
		if strings.Contains(w.news()[0], never) {
			t.Errorf("%q is shown: %s", never, w.news()[0])
		}
	}
}

func TestTenMessagesWithCommentsADay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-26")
	w := newRead(t)
	w.command(rig.Requester, "watch !1", watchesNow)
	if left := 24*time.Hour - w.Clock.Now().UTC().Sub(w.Clock.Now().UTC().Truncate(24*time.Hour)); left < 2*time.Hour {
		w.Clock.Advance(left)
	}
	for i := range 12 {
		w.comment("", fmt.Sprintf("Remark %d.", i), nil)
		w.look(time.Minute)
		w.look(4 * time.Minute)
	}
	if n := len(w.news()); n != 10 {
		t.Fatalf("%d messages on one day, want 10", n)
	}
	w.look(24 * time.Hour)
	got := w.news()
	if len(got) != 11 {
		t.Fatalf("%d messages after the next day, want 11", len(got))
	}
	w.contains(got[10], "Remark 10.", "Remark 11.")
}

func TestTheWatchEnds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-27")
	w := newRead(t)
	w.command(rig.Requester, "watch !1", watchesNow)
	w.look(6 * 24 * time.Hour)
	w.silent()
	w.look(25 * time.Hour)
	w.look(time.Hour)
	w.once("New comments on the merge request group/app!1 no longer come here: there was none for 7 days. Mention me with `watch !1` to go on.")
	w.command(rig.Requester, "watch !1", watchesNow)
	w.comment("", "Late", nil)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"})
	w.look(time.Hour)
	if got := w.news(); len(got) != 2 || !strings.Contains(got[1], "was merged. Its new comments no longer come here.") {
		t.Errorf("the thread was told %q", got)
	}
}

func TestTheWatchStaysEndedWhenTheMergeRequestIsReopened(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-27")
	w := newRead(t)
	w.command(rig.Requester, "watch !1", watchesNow)
	w.look(0)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "closed", "closed_by": fakegitlab.Person(2, "reviewer")})
	w.look(time.Minute)
	w.once("was closed. Its new comments no longer come here.")
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "opened", "closed_by": nil})
	w.again("one more thing", 2)
	w.has("success")
	w.look(0)
	w.comment("", "Late", nil)
	w.look(5 * time.Minute)
	w.look(5 * time.Minute)
	w.shows("pipeline passed, 1 comment.")
	w.once("was closed.")
}

func TestNoCommentIsLostOrShownTwiceByARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-28")
	for name, posted := range map[string]bool{"before the message is posted": false, "after it is posted": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newRead(t)
			w.command(rig.Requester, "watch !1", watchesNow)
			w.comment("", "Once and only once", nil)
			w.look(0)
			w.serve()
			var tries atomic.Int32
			w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method != "chat.postMessage" {
					return nil
				}
				tries.Add(1)
				return &fakeslack.Fault{Status: 502, AfterEffect: posted}
			})
			w.Clock.Advance(4 * time.Minute)
			w.Must(w.pass())
			rig.Eventually(t, "a post without an answer", func() bool { return tries.Load() > 0 })
			w.halt()
			w.Slack.SetFault(nil)
			w.Clock.Advance(2 * time.Minute)
			w.serve()
			w.look(5 * time.Minute)
			w.look(5 * time.Minute)
			w.once("Once and only once")
		})
	}
}
