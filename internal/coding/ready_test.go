//go:build linux

package coding_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func blocksOf(m fakeslack.Message) (all []any) {
	json.Unmarshal(m.Blocks, &all)
	return all
}

func (w *followed) standsAt(ts string) {
	w.T.Helper()
	if now := w.shows(); now.TS != ts {
		w.T.Errorf("the state stands at %s, want %s", now.TS, ts)
	}
}

func (w *followed) newestAnswer() fakeslack.Message {
	w.T.Helper()
	var ts string
	w.Must(w.DB.QueryRow(w.T.Context(), "select answer_ts from runs where answer_ts <> '' order by created_at desc limit 1").Scan(&ts))
	m, _ := w.Slack.Message(rig.Channel, ts)
	return m
}

func (w *followed) publishesAgain(first string) {
	w.T.Helper()
	w.says(func(q asked) move {
		if strings.HasPrefix(q.last, "Published ") {
			return says(result(first))
		}
		return move{tool: "publish", in: change(nil)}
	})
	w.Mention(rig.Requester, w.root, "publish it once more")
	w.Posted(w.root, first)
	w.quiet(w.root)
}

func TestTheStateStandsBelowTheAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-45", "WCH-47", "FBK-1")
	w := newFollowed(t)
	answer := w.Posted(w.root, "published it")
	w.shows("Merge request group/app!1: draft.")
	w.standsAt(answer.TS)
	before := w.body(answer.TS)
	if got := strings.Join(w.buttonsOf(answer, "group/app"), ", "); got != "Ready for review, Open MR" {
		t.Errorf("the buttons %s", got)
	}
	w.contains(string(answer.Blocks), `"url":"https://gitlab.example.com/group/app/-/merge_requests/1"`, "ready_for_review:"+w.forge.ids["group/app"])
	posts := len(w.Own(w.root))
	for _, step := range []struct{ status, shows string }{{"running", "draft, pipeline running, 0 comments."}, {"success", "draft, pipeline passed, 0 comments."}, {"canceled", "draft, pipeline canceled, 0 comments."}} {
		w.has(step.status)
		w.look(5 * time.Minute)
		w.shows(step.shows)
		w.standsAt(answer.TS)
		if now := w.body(answer.TS); now != before {
			t.Errorf("the answer changed from %s to %s", before, now)
		}
	}
	labels := w.shows().Buttons()
	if n := len(labels); labels[n-2].Text != "Helpful" || labels[n-1].Text != "Not helpful" {
		t.Errorf("the votes are not last: %v", labels)
	}
	if now := len(w.Own(w.root)); now != posts+1 {
		t.Errorf("%d posts, want %d and the message about the canceled pipeline", now, posts)
	}
}

func TestTheStateMovesToTheNewestAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-45", "WCH-46")
	for name, c := range map[string]struct {
		looks, same bool
	}{
		"another commit": {true, false}, "the same commit": {true, true}, "before the first look": {false, false}, "the same commit before the first look": {false, true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			first := w.Posted(w.root, "published it")
			body := w.body(first.TS)
			if c.looks {
				w.has("manual")
				w.look(0)
				w.shows("pipeline waiting for a manual job")
			}
			if c.same {
				w.publishesAgain("once more")
			} else {
				w.again("one more thing", 2)
			}
			second := w.newestAnswer()
			if second.TS == first.TS || stateOf(second, "group/app") == "" {
				t.Fatal("the new answer came without the state")
			}
			w.look(0)
			w.shows("Merge request group/app!1: draft, ")
			w.standsAt(second.TS)
			if now := w.body(first.TS); now != body {
				t.Errorf("the old answer changed from %s to %s", body, now)
			}
			if got := len(w.statuses()); got != 0 {
				t.Errorf("%d messages of its own", got)
			}
			if c.looks && len(w.news()) != 1 {
				t.Errorf("the thread was told %q", w.news())
			}
		})
	}
}

func TestWhatIsNoAnswerTakesTheStateFromNobody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-45")
	w := newFollowed(t)
	first := w.Posted(w.root, "published it")
	w.has("running")
	w.look(0)
	hold, release := w.gate()
	work := w.publisher("Round prices")
	w.says(func(q asked) move {
		if strings.HasPrefix(q.last, "Published ") {
			<-hold
		}
		return work(q)
	})
	w.Mention(rig.Requester, w.root, "one more thing")
	rig.Eventually(t, "the second publication", func() bool { return len(strings.Fields(w.git())) == 2 })
	w.ends("stop")
	release()
	w.quiet(w.root)
	w.has("success")
	w.look(time.Minute)
	w.shows("draft, pipeline passed")
	w.standsAt(first.TS)
	w.accepts()
	w.shows("ready for review", "Marked as ready by")
	w.standsAt(first.TS)
}

func TestADeletedAnswerLeavesTheStateAMessageOfItsOwn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-46")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	w.apart()
	w.becomes("success")
	w.look(time.Minute)
	apart := w.shows("draft, pipeline passed")
	if len(w.statuses()) != 1 || strings.Join(w.buttonsOf(apart, "group/app"), ", ") != "Ready for review, Open MR" {
		t.Errorf("the message of its own has the buttons %v", apart.Buttons())
	}
	w.look(5 * time.Minute)
	w.standsAt(apart.TS)
	w.again("one more thing", 2)
	w.look(0)
	w.shows("draft")
	w.standsAt(w.newestAnswer().TS)
	if len(w.statuses()) != 0 {
		t.Error("the message of its own stayed beside the answer")
	}
}

func TestAMergeRequestFromBeforeGetsItsButtons(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-47")
	w := newFollowed(t)
	w.has("success")
	w.apart()
	w.look(0)
	old := w.shows("draft, pipeline passed")
	w.exec("update runs set published = '{}'")
	w.exec("update followed set wanted = '', shown_run = null, seen_run = null, shown = $1, line = line || ' It stays a draft, because `stop` ended my work on it.'", bare(old))
	edits := len(old.Versions)
	w.serve()
	w.look(5 * time.Minute)
	now := w.shows("draft, pipeline passed")
	if now.TS != old.TS || len(now.Versions) != edits+1 || strings.Contains(now.Text, "It stays a draft") {
		t.Errorf("the message became %s with %d versions: %s", now.TS, len(now.Versions), now.Text)
	}
	w.accepts()
	w.shows("ready for review", "Marked as ready by")
	w.standsAt(old.TS)
}

func TestAStateTheVersionBeforeShowedApartComesBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-45")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	answer := w.shows("pipeline running")
	apart := w.Own(w.root)[0]
	if apart.TS == answer.TS {
		t.Fatal("the thread has only the answer")
	}
	w.exec("update followed set shown = 'Merge request', message_ts = $1", apart.TS)
	w.becomes("success")
	w.look(time.Minute)
	w.shows("draft, pipeline passed")
	w.standsAt(answer.TS)
	if m, _ := w.Slack.Message(rig.Channel, apart.TS); !m.Deleted {
		t.Error("the message of its own stayed")
	}
}

func TestAMoveThatBreaksOffIsFinished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-32", "WCH-46")
	for _, apart := range []bool{false, true} {
		for _, after := range []bool{false, true} {
			for step := range 2 {
				t.Run(fmt.Sprintf("apart %v, step %d, done %v", apart, step+1, after), func(t *testing.T) {
					t.Parallel()
					w := newFollowed(t)
					w.has("running")
					if apart {
						w.apart()
					}
					w.look(0)
					w.again("one more thing", 2)
					w.has("success")
					w.serve()
					calls := 0
					w.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
						if method != "chat.update" && method != "chat.delete" {
							return nil
						}
						if calls++; calls <= step {
							return nil
						}
						return &fakeslack.Fault{Status: 502, AfterEffect: after}
					})
					w.look(0)
					w.Slack.SetFault(nil)
					if calls <= step {
						t.Fatalf("%d edits, want more than %d", calls, step)
					}
					w.serve()
					w.look(time.Minute)
					w.shows("draft, pipeline passed")
					w.standsAt(w.newestAnswer().TS)
					w.silent()
				})
			}
		}
	}
}

func TestARefusedEditIsMadeUpFor(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-32", "WCH-45")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.update" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	w.becomes("success")
	w.look(time.Minute)
	w.shows("pipeline running")
	w.Slack.SetFault(nil)
	w.look(time.Minute)
	w.shows("pipeline passed")
}

func (w *followed) twice() {
	w.T.Helper()
	w.project("group/api", map[string]string{"b.txt": "one\n"})
	w.exec(`with planned as (insert into planned_projects (plan_id, project_id, checkout, branch, published) select plan_id, $1, 'api', target, true from publications returning plan_id)
		insert into publications (conversation_id, project_id, project, plan_id, target, run_id, branch, base, commits, commit, tree, iid, url, draft)
		select conversation_id, $1, 'group/api', planned.plan_id, target, run_id, branch, base, commits, commit, tree, 1, 'https://gitlab.example.com/group/api/-/merge_requests/1', 'begun' from publications, planned`, w.forge.ids["group/api"])
	w.exec("update runs set published = array_append(published, $1) where published <> '{}'", w.forge.ids["group/api"])
}

func TestTwoMergeRequestsKeepTheirOwnState(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-45", "WCH-46", "WCH-47")
	w := newFollowed(t)
	first := w.Posted(w.root, "published it")
	w.twice()
	w.has("success")
	w.look(0)
	both, _ := w.Slack.Message(rig.Channel, first.TS)
	w.contains(strings.Join(w.buttonsOf(both, "group/app"), ", "), "Ready for review: group/app, Open MR: group/app")
	w.contains(strings.Join(w.buttonsOf(both, "group/api"), ", "), "Open MR: group/api")
	w.contains(stateOf(both, "group/app"), "draft, pipeline passed")
	w.contains(stateOf(both, "group/api"), "Merge request group/api!1: ")
	w.says(w.publisher("Round prices"))
	w.again("one more thing", 2)
	w.look(0)
	w.standsAt(w.newestAnswer().TS)
	left := w.holding("group/api")
	if len(left) != 1 || left[0].TS != first.TS {
		t.Fatalf("%d messages hold the state of the other merge request", len(left))
	}
	w.contains(strings.Join(w.buttonsOf(left[0], "group/api"), ", "), "Open MR")
	if len(w.buttonsOf(left[0], "group/app")) != 0 || strings.Contains(strings.Join(w.buttonsOf(left[0], "group/api"), ""), ":") {
		t.Errorf("the old answer has the buttons %v", left[0].Buttons())
	}
}

func (w *followed) another(kind, state string) {
	w.T.Helper()
	w.exec(`insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state)
		select 'meanwhile', $1, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, '', $2 from runs limit 1`, kind, state)
}

func TestAQuestionThatWaitsHoldsNoPressBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-49")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.another("mention", "waiting")
	w.accepts()
	w.shows("ready for review", "Marked as ready by")
}

func TestAPressThatComesAtTheWrongTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-49")
	passed := func(w *followed) { w.has("success"); w.look(0) }
	is := func(status string, jobs ...object) func(w *followed) {
		return func(w *followed) { w.has(status, jobs...); w.look(0) }
	}
	const working = "I’m still working in this thread. Press again when that is done."
	for name, c := range map[string]struct {
		before func(w *followed)
		told   string
	}{
		"before the first look": {func(*followed) {}, "Its pipeline has not passed yet."},
		"running":               {is("running"), "Its pipeline still runs."},
		"failed":                {is("failed"), "Its pipeline failed."},
		"a manual job":          {is("manual"), "Its pipeline waits for a manual job."},
		"canceled":              {is("canceled"), "Its pipeline was canceled."},
		"skipped":               {is("skipped"), "Its pipeline was skipped."},
		"somebody else pushed": {func(w *followed) {
			w.forge.git.Commit("group/app", w.request()["source_branch"].(string), map[string]string{"x": "x"})
			w.look(0)
		}, "somebody else pushed to the branch"},
		"a request at work":    {func(w *followed) { passed(w); w.another("mention", "working") }, working},
		"a comment at work":    {func(w *followed) { passed(w); w.another("comment", "working") }, working},
		"an answer on its way": {func(w *followed) { passed(w); w.another("mention", "answered") }, working},
		"a publication":        {func(w *followed) { passed(w); w.exec("update publications set sending = true") }, working},
		"a new commit":         {func(w *followed) { passed(w); w.exec("update publications set commit = 'new'") }, "Its pipeline has not passed yet."},
		"no longer a draft":    {func(w *followed) { passed(w); w.exec("update publications set draft = ''") }, "This merge request is no longer a draft."},
		"merged":               {func(w *followed) { passed(w); w.exec("update followed set ended = 'merged'") }, "This merge request is no longer a draft."},
		"somebody was faster":  {func(w *followed) { passed(w); w.exec("update followed set ready_by = $1", rig.Requester) }, "Already on it: <@" + rig.Requester + "> pressed before you."},
		"pressed twice":        {func(w *followed) { passed(w); w.exec("update followed set ready_by = $1", rig.Colleague) }, "Already on it: you pressed before."},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			c.before(w)
			var was, now string
			read := func(into *string) {
				w.Must(w.DB.QueryRow(t.Context(), "select coalesce(string_agg(ready_by || look_at::text, ''), '') from followed").Scan(into))
			}
			read(&was)
			w.press(rig.Colleague, c.told)
			if read(&now); now != was {
				t.Errorf("the press changed %q to %q", was, now)
			}
			if w.puts() != 0 {
				t.Error("something was written to GitLab")
			}
		})
	}
}

func TestAPressOnAnotherThreadDoesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-49")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	m := w.shows()
	var ready fakeslack.Button
	for _, b := range m.Buttons() {
		if b.Text == "Ready for review" {
			ready = b
		}
	}
	w.exec("insert into conversations (team_id, channel_id, thread_ts) select team_id, channel_id, '1.000001' from conversations")
	w.exec("update conversations set thread_ts = case thread_ts when '1.000001' then $1 else '1.000002' end", w.root)
	w.Slack.Click(rig.Colleague, m.Channel, m.TS, ready)
	w.Told(rig.Colleague, "This merge request is no longer a draft.")
	if n := w.count("followed where ready_by <> ''"); n != 0 {
		t.Error("a press counts for a thread it was not made in")
	}
}

func TestPressesEndTheDraftOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-11", "WCH-48")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.Mention(rig.Requester, w.root, "stop")
	w.Told(rig.Requester, "There’s nothing here to stop.")
	w.press(rig.Colleague, "Marking it as ready.")
	w.press(rig.Requester, "pressed before you")
	w.press(rig.Colleague, "you pressed before")
	w.serve()
	w.look(0)
	w.look(5 * time.Minute)
	w.shows("ready for review, pipeline passed", "Marked as ready by <@"+rig.Colleague+">.")
	if got := strings.Join(w.buttonsOf(w.shows(), "group/app"), ", "); got != "Open MR" {
		t.Errorf("the buttons %s", got)
	}
	if n := w.puts(); n != 1 {
		t.Errorf("%d writes to GitLab, want one", n)
	}
	w.silent()
}

func TestAPressCountsLongAfterThePublication(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-48")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.Clock.Advance(100 * 24 * time.Hour)
	w.accepts()
	w.shows("ready for review", "Marked as ready by")
}

func TestADropOfThePressIsSaid(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-50")
	const again = "The pipeline runs again; press *Ready for review* once it has passed."
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.press(rig.Colleague, "Marking it as ready.")
	w.has("running")
	w.look(0)
	w.shows("draft, pipeline running", again)
	w.look(time.Minute)
	w.shows("draft, pipeline running", again)
	w.press(rig.Colleague, "Its pipeline still runs.")
	w.becomes("success")
	w.look(time.Minute)
	if text := stateOf(w.shows("draft, pipeline passed", "CI passed"), "group/app"); strings.Contains(text, again) {
		t.Errorf("the state still says %s", text)
	}
	if w.puts() != 0 {
		t.Error("a press that was dropped ended the draft")
	}
	w.accepts()
	w.shows("ready for review", "Marked as ready by")
}

func TestAPressEndsWithANewCommit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-50")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.press(rig.Colleague, "Marking it as ready.")
	w.again("one more thing", 2)
	w.has("success")
	w.look(0)
	w.look(5 * time.Minute)
	w.shows("draft, pipeline passed")
	if w.puts() != 1 || w.request()["draft"] != true {
		t.Errorf("%d writes; draft %v", w.puts(), w.request()["draft"])
	}
}

func TestAPressOfAPipelineThatFailsIsDropped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-50")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.press(rig.Colleague, "Marking it as ready.")
	w.has("failed", failing(21, "test"))
	w.look(0)
	w.published(2)
	if n := w.count("followed where ready_by <> ''"); n != 0 || w.runs("repair") != 1 {
		t.Errorf("%d presses left, %d repairs", n, w.runs("repair"))
	}
}

func (w *followed) pressesDuringTheLook() (pressed func() bool) {
	done := false
	press := sync.OnceFunc(func() {
		m := w.shows()
		for _, b := range m.Buttons() {
			if b.Text == "Ready for review" {
				w.Slack.Click(rig.Colleague, m.Channel, m.TS, b)
			}
		}
		rig.Eventually(w.T, "the press", func() bool { return w.count("followed where ready_by <> ''") == 1 })
		done = true
	})
	w.hub.SetLost(func(c fakegitlab.Call, answered bool) bool {
		if c.Method == "GET" && strings.HasSuffix(c.Path, "/merge_requests/1") && !answered {
			press()
		}
		return false
	})
	return func() bool { w.hub.SetLost(nil); return done }
}

func TestAPressDuringALookIsNotLost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-48", "WCH-50")
	for name, c := range map[string]struct {
		meanwhile string
		first     []string
		then      []string
	}{
		"the pipeline still counts": {"", []string{"draft, pipeline passed"}, []string{"ready for review", "Marked as ready by"}},
		"the pipeline runs again":   {"running", []string{"draft, pipeline passed"}, []string{"draft, pipeline running", "The pipeline runs again; press *Ready for review*"}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.has("success")
			w.look(0)
			if c.meanwhile != "" {
				w.has(c.meanwhile)
			}
			pressed := w.pressesDuringTheLook()
			w.look(5 * time.Minute)
			if !pressed() || w.count("followed where ready_by <> ''") != 1 {
				t.Fatal("the look lost the press")
			}
			w.shows(c.first...)
			w.look(0)
			w.shows(c.then...)
		})
	}
}

func TestAnEndThatBeganIsFinished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-48")
	marked := "Marked as ready by <@" + rig.Colleague + ">."
	for name, c := range map[string]struct {
		meanwhile func(w *followed)
		shows     []string
		puts      int
		repairs   int
		news      string
	}{
		"the pipeline still counts": {nil, []string{"ready for review, pipeline passed", "CI passed", marked}, 1, 0, ""},
		"the pipeline runs again":   {func(w *followed) { w.has("running") }, []string{"ready for review, pipeline running", marked}, 1, 0, ""},
		"the pipeline failed":       {func(w *followed) { w.has("failed", failing(21, "test")) }, nil, 1, 1, ""},
		"the pipeline was canceled": {func(w *followed) { w.has("canceled") }, []string{"ready for review, pipeline canceled", "was canceled"}, 1, 0, "was canceled"},
		"merged":                    {func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"}) }, []string{"merged, pipeline passed"}, 0, 0, "was merged"},
		"closed":                    {func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "closed"}) }, []string{"closed, pipeline passed"}, 0, 0, "was closed"},
		"muted":                     {func(w *followed) { w.exec("update conversations set muted = true") }, []string{"ready for review", marked}, 1, 0, ""},
		"stop":                      {func(w *followed) { w.exec("update followed set stopped_at = clock_timestamp()") }, []string{"ready for review", marked}, 1, 0, ""},
	} {
		for _, done := range []bool{false, true} {
			if done && (name == "merged" || name == "closed") {
				continue
			}
			t.Run(fmt.Sprintf("%s, written %v", name, done), func(t *testing.T) {
				t.Parallel()
				w := newFollowed(t)
				w.has("success")
				w.look(0)
				w.press(rig.Colleague, "Marking it as ready.")
				w.hub.SetLost(func(call fakegitlab.Call, answered bool) bool { return call.Method == "PUT" && answered == done })
				w.look(0)
				if n := w.count("publications where draft = 'ending'"); n != 1 {
					t.Fatal("the end of the draft did not begin")
				}
				w.hub.SetLost(nil)
				w.serve()
				if c.meanwhile != nil {
					c.meanwhile(w)
				}
				w.look(time.Minute)
				w.look(time.Minute)
				if c.shows != nil {
					w.shows(c.shows...)
				}
				if n := w.count("publications where draft = 'ending'") + w.count("followed where ready_by <> ''"); n != 0 {
					t.Error("the end of the draft is still under way")
				}
				if n := w.puts() - c.repairs; n != c.puts {
					t.Errorf("%d writes to GitLab, want %d", n, c.puts)
				}
				if name != "merged" && name != "closed" && w.request()["draft"] != false {
					t.Error("it is still a draft")
				}
				if n := w.runs("repair"); n != c.repairs {
					t.Errorf("%d repairs, want %d", n, c.repairs)
				}
				if c.news == "" {
					w.silent()
				} else {
					w.once(c.news)
				}
			})
		}
	}
}

func TestAnEndFromBeforeIsFinished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-48")
	w := newFollowed(t)
	w.has("success")
	w.exec("update publications set draft = 'ending'")
	w.look(0)
	w.shows("ready for review", "It is ready for review now.")
	if n := w.count("publications where draft <> ''"); n != 0 || w.puts() != 1 {
		t.Errorf("%d drafts, %d writes", n, w.puts())
	}
}
