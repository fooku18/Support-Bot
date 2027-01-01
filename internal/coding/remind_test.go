//go:build linux

package coding_test

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

const reminds = "has had no activity for"

func (w *followed) at(zone string, week int, day time.Weekday, hour, minute int) time.Time {
	w.T.Helper()
	place, err := time.LoadLocation(zone)
	w.Must(err)
	now := time.Now().In(place)
	ahead := 7 - (int(now.Weekday())+6)%7
	return time.Date(now.Year(), now.Month(), now.Day()+ahead+7*(week+1)+(int(day)+6)%7, hour, minute, 0, 0, place)
}

func (w *followed) lookAt(t time.Time) {
	w.T.Helper()
	w.look(t.Sub(w.Clock.Now()))
}

func (w *followed) lookAgain() {
	w.T.Helper()
	w.look(time.Hour + time.Minute)
}

func (w *followed) touched(t time.Time) {
	w.hub.Edit(w.app, 1, fakegitlab.Object{"updated_at": t.UTC().Format(time.RFC3339)})
}

func (w *followed) monday() time.Time { return w.at("Europe/Berlin", 0, time.Monday, 9, 30) }

func (w *followed) thursday() time.Time { return w.at("Europe/Berlin", 0, time.Thursday, 10, 15) }

func (w *followed) rests(status string, jobs ...object) {
	w.T.Helper()
	if status != "" {
		w.has(status, jobs...)
	}
	w.look(3 * time.Minute)
	w.touched(w.monday())
}

func (w *followed) reminders() (out []string) {
	for _, text := range w.news() {
		if strings.Contains(text, reminds) {
			out = append(out, text)
		}
	}
	return out
}

func (w *followed) reminded(times int) {
	w.T.Helper()
	if got := w.reminders(); len(got) != times {
		w.T.Errorf("%d reminders, want %d: %q", len(got), times, got)
	}
	if got := w.count("followed where reminded_at is not null"); got != min(times, 1) {
		w.T.Errorf("%d merge requests count as reminded of, want %d", got, min(times, 1))
	}
}

func TestAStalledMergeRequestIsRemindedOfOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-34", "WCH-42", "WCH-43")
	w := newFollowed(t)
	w.rests("success")
	w.lookAt(w.at("Europe/Berlin", 0, time.Thursday, 9, 10))
	w.reminded(0)
	w.lookAt(w.thursday())
	w.reminded(1)
	w.once("<@" + rig.Requester + "> The merge request group/app!1 " + reminds + " 3 working days. It is still a draft: press **Ready for review** in this thread when it is done. Close it if it is no longer needed.")
	w.look(time.Hour)
	w.serve()
	w.look(time.Hour)
	w.reminded(1)
	w.says(func(asked) move { return says("It means this.") })
	w.Mention(rig.Requester, w.root, "what does that mean?")
	w.Posted(w.root, "It means this.")
	w.quiet(w.root)
	w.contains(w.newest().last, reminds)
	w.says(planner(w.publisher("Round prices")))
	w.again("one more thing", 2)
	w.has("success")
	w.look(time.Minute)
	w.touched(w.at("Europe/Berlin", 1, time.Monday, 9, 30))
	w.lookAt(w.at("Europe/Berlin", 1, time.Thursday, 10, 0))
	w.reminded(1)
}

func TestWhatAReminderSaysIsMissing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-42", "WCH-43")
	const (
		byPress  = "It is still a draft: press **Ready for review** in this thread when it is done. Close it"
		onGitLab = "It is still a draft: mark it as ready in GitLab when it is done. Close it"
	)
	for name, c := range map[string]struct {
		settle func(w *followed)
		words  string
	}{
		"the end of a draft in a project without pipelines": {func(w *followed) { w.rests("") }, byPress},
		"a review": {func(w *followed) {
			w.rests("success")
			w.accepts()
			w.rests("")
		}, "It waits for a review or a merge. Close it"},
		"the end of a draft of a person": {func(w *followed) {
			w.has("success")
			w.look(0)
			w.accepts()
			w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Draft: Round prices"})
			w.rests("")
		}, onGitLab},
		"the end of a draft after stop": {func(w *followed) {
			w.has("running")
			w.look(0)
			w.Mention(rig.Requester, w.root, "stop")
			w.Told(rig.Requester, "Stopped.")
			w.rests("success")
		}, byPress},
		"a repair after stop": {func(w *followed) {
			w.has("running")
			w.look(0)
			w.Mention(rig.Requester, w.root, "stop")
			w.Told(rig.Requester, "Stopped.")
			w.rests("failed", failing(21, "test"))
		}, "`stop` ended the repairs of this thread"},
		"a manual job":        {func(w *followed) { w.rests("manual") }, "waits for a manual job. A person must act: "},
		"a canceled pipeline": {func(w *followed) { w.rests("canceled") }, "was canceled. A person must act: "},
		"a skipped pipeline":  {func(w *followed) { w.rests("skipped") }, "was skipped. A person must act: "},
		"a failed pipeline":   {func(w *followed) { w.rests("failed") }, "failed outside its jobs"},
		"a repair that published nothing": {func(w *followed) {
			w.says(func(asked) move { return says("No change helps.") })
			w.rests("failed", failing(21, "test"))
			w.look(5 * time.Minute)
		}, "the repair published no change. A person must act: "},
		"a pipeline": {func(w *followed) {
			w.hub.SetBranchPipeline(w.app, "main", fakegitlab.Object{"id": 5, "status": "success", "sha": fakegitlab.SHA(1)})
			w.Clock.Advance(time.Hour)
			w.rests("")
		}, "No pipeline started for"},
		"a result": {func(w *followed) {
			w.has("running")
			w.Clock.Advance(25 * time.Hour)
			w.rests("")
		}, "has no result 24 hours after the last publication"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			c.settle(w)
			w.lookAt(w.thursday())
			w.reminded(1)
			got := strings.Join(w.reminders(), "\n")
			w.contains(got, c.words, "Close it if it is no longer needed.")
			if c.words != "It waits for a review or a merge. Close it" && strings.Contains(got, "waits for a review") {
				t.Errorf("it is said to wait for a review: %s", got)
			}
		})
	}
}

func TestAReminderKeepsToTheDayOfTheRequester(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-44")
	for name, c := range map[string]struct {
		zone, counts string
	}{
		"far away": {"Asia/Tokyo", "Asia/Tokyo"},
		"unknown":  {"Nowhere/Town", "UTC"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Flags: map[string]any{"tz": c.zone}})
			w.rests("success")
			w.touched(w.at(c.counts, 0, time.Monday, 8, 0))
			for _, early := range []time.Time{w.at(c.counts, 0, time.Saturday, 12, 0), w.at(c.counts, 0, time.Sunday, 12, 0), w.at(c.counts, 1, time.Monday, 8, 50), w.at(c.counts, 1, time.Monday, 17, 10)} {
				w.lookAt(early)
				w.reminded(0)
			}
			w.touched(w.at(c.counts, 0, time.Thursday, 8, 0))
			w.lookAt(w.at(c.counts, 1, time.Tuesday, 8, 50))
			w.reminded(0)
			w.lookAt(w.at(c.counts, 1, time.Tuesday, 9, 55))
			w.reminded(1)
		})
	}
}

func TestWhatIsNotRemindedOf(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-9", "WCH-29", "WCH-31", "WCH-42", "WCH-44")
	for name, c := range map[string]struct {
		before func(w *followed)
		after  func(w *followed)
	}{
		"merged":               {before: func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged", "updated_at": w.stamp()}) }},
		"closed":               {before: func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "closed", "updated_at": w.stamp()}) }},
		"deleted":              {before: func(w *followed) { w.hub.Forget(w.app) }},
		"no time":              {before: func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"updated_at": nil}) }},
		"a time in the future": {before: func(w *followed) { w.touched(w.thursday().Add(time.Hour)) }},
		"activity":             {before: func(w *followed) { w.touched(w.monday().Add(3 * time.Hour)) }},
		"quiet for too long":   {before: func(w *followed) { w.touched(w.monday().Add(-15 * 24 * time.Hour)) }},
		"muted": {
			func(w *followed) { w.exec("update conversations set muted = true") },
			func(w *followed) { w.exec("update conversations set muted = false") },
		},
		"no access": {
			func(w *followed) { w.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) },
			func(w *followed) { w.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague, rig.Requester) },
		},
		"a push of somebody else": {before: func(w *followed) {
			w.forge.git.Commit("group/app", w.request()["source_branch"].(string), map[string]string{"x": "x"})
			w.look(5 * time.Minute)
			w.touched(w.monday())
		}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.rests("success")
			c.before(w)
			w.lookAt(w.thursday())
			w.lookAgain()
			w.reminded(0)
			if c.after != nil {
				c.after(w)
				w.lookAgain()
				w.reminded(1)
			}
		})
	}
}

func (w *followed) stamp() string { return w.monday().UTC().Format(time.RFC3339) }

func (w *followed) beforeTheSecondRead(do func()) {
	reads := 0
	w.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "GET" && strings.HasSuffix(c.Path, "/merge_requests/1") && !done {
			if reads++; reads == 2 {
				do()
			}
		}
		return false
	})
}

func TestEverythingIsCheckedAgainBeforeAReminder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-44")
	runIn := func(kind, state string) func(w *followed) {
		return func(w *followed) {
			w.exec(`insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state)
				select 'meanwhile', $1, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, '', $2 from runs limit 1`, kind, state)
		}
	}
	noRun := func(w *followed) { w.exec("delete from runs where event_key = 'meanwhile'") }
	for name, c := range map[string]struct {
		change, back func(w *followed)
		later        int
	}{
		"muted": {
			func(w *followed) { w.exec("update conversations set muted = true") },
			func(w *followed) { w.exec("update conversations set muted = false") }, 1,
		},
		"a request at work":             {runIn("mention", "working"), noRun, 1},
		"a request in the queue":        {runIn("mention", "queued"), noRun, 1},
		"an answer on its way":          {runIn("mention", "answered"), noRun, 1},
		"a question on its way":         {runIn("mention", "asking"), noRun, 1},
		"a comment at work":             {runIn("comment", "working"), noRun, 1},
		"a repair that waits":           {runIn("repair", "waiting"), noRun, 1},
		"a publication that begins":     {func(w *followed) { w.exec("update publications set sending = true") }, func(w *followed) { w.exec("update publications set sending = false") }, 1},
		"a commit of a new publication": {func(w *followed) { w.exec("update publications set commit = 'new', commits = commits || 'new'::text") }, nil, 0},
		"a new request that published": {func(w *followed) {
			runIn("mention", "done")(w)
			w.exec("update publications set run_id = (select id from runs where event_key = 'meanwhile')")
		}, func(*followed) {}, 1},
		"a press":            {func(w *followed) { w.exec("update followed set ready_by = $1", rig.Colleague) }, func(w *followed) { w.exec("update followed set ready_by = ''") }, 1},
		"a reminder":         {func(w *followed) { w.exec("update followed set reminded_at = now()") }, func(w *followed) { w.exec("update followed set reminded_at = null") }, 1},
		"activity in GitLab": {func(w *followed) { w.touched(w.monday().Add(3 * time.Hour)) }, nil, 0},
		"merged":             {func(w *followed) { w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged", "updated_at": w.stamp()}) }, nil, 0},
		"deleted":            {func(w *followed) { w.hub.Forget(w.app) }, nil, 0},
		"a push of somebody else": {func(w *followed) {
			w.forge.git.Commit("group/app", w.request()["source_branch"].(string), map[string]string{"x": "x"})
		}, nil, 0},
		"another pipeline": {func(w *followed) { w.has("success") }, nil, 0},
		"five o'clock":     {func(w *followed) { w.Clock.Advance(8 * time.Hour) }, func(w *followed) { w.Clock.Advance(16 * time.Hour) }, 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.rests("success")
			w.stored()
			w.Clock.Advance(w.thursday().Sub(w.Clock.Now()))
			changed := false
			w.beforeTheSecondRead(func() { changed = true; c.change(w) })
			w.Must(w.pass())
			w.hub.SetLost(nil)
			if !changed {
				t.Fatal("the merge request was not read again")
			}
			if got := w.reminders(); len(got) != 0 {
				t.Fatalf("the thread was told %q", got)
			}
			if c.back != nil {
				c.back(w)
			}
			w.lookAgain()
			w.reminded(c.later)
		})
	}
}

func TestAPipelineThatWaitsMeanwhileIsToldFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-43", "WCH-44")
	w := newFollowed(t)
	w.rests("success")
	w.beforeTheSecondRead(func() { w.becomes("manual") })
	w.lookAt(w.thursday())
	w.hub.SetLost(nil)
	w.silent()
	w.lookAgain()
	w.once("waits for a manual job")
	w.reminded(0)
	w.lookAgain()
	w.reminded(1)
	w.contains(w.reminders()[0], "waits for a manual job. A person must act: ")
}

func TestAConnectionWithdrawnDuringTheLookEndsTheReminder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-29", "WCH-44")
	w := newFollowed(t)
	w.rests("success")
	withdrawn := false
	w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.info" && !withdrawn && w.Clock.Now().After(w.monday()) {
			withdrawn = true
			w.exec("update connections set enabled = false")
		}
		return nil
	})
	w.lookAt(w.thursday())
	w.Slack.SetFault(nil)
	if !withdrawn {
		t.Fatal("nobody asked for the time zone")
	}
	w.reminded(0)
	w.exec("update connections set enabled = true")
	w.lookAgain()
	w.reminded(1)
}

func TestTheRateLimitHoldsAReminderBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-36", "WCH-44")
	w := newFollowed(t)
	w.rests("success")
	reads := 0
	w.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
		if !strings.HasSuffix(c.Path, "/merge_requests/1") {
			return nil
		}
		if reads++; reads < 2 {
			return nil
		}
		return &fakegitlab.Fault{Status: 429, Header: map[string]string{"Retry-After": "60"}, Body: `{"message":"429 Too Many Requests"}`}
	})
	w.lookAt(w.thursday())
	w.hub.SetFault(nil)
	if reads != 2 {
		t.Errorf("the merge request was read %d times, want 2", reads)
	}
	w.reminded(0)
	w.look(time.Minute)
	w.reminded(1)
}

func TestARepairThatWaitsHoldsAReminderBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-44")
	w := newFollowed(t)
	w.says(func(q asked) move {
		if q.step == 0 {
			return move{tool: "ask_user", in: object{"question": "The test wants whole numbers. Change it?"}}
		}
		return says("Then nothing changes.")
	})
	w.has("failed", failing(21, "test"))
	w.look(0)
	w.Posted(w.root, "The test wants whole numbers.")
	w.waits(w.root)
	w.becomes("success")
	w.look(5 * time.Minute)
	w.shows("pipeline passed")
	w.touched(w.monday())
	w.lookAt(w.thursday())
	w.reminded(0)
	w.Say(rig.Requester, w.root, "no, leave it")
	w.Posted(w.root, "Then nothing changes.")
	w.quiet(w.root)
	w.lookAgain()
	w.reminded(1)
}

func TestAReminderThatFailedComesLater(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-42")
	for name, c := range map[string]struct {
		fault fakeslack.Fault
		posts int
	}{
		"refused":       {fakeslack.Fault{Error: "restricted_action"}, 0},
		"a lost answer": {fakeslack.Fault{Status: 502, AfterEffect: true}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.rests("success")
			w.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if method == "chat.postMessage" && strings.Contains(p.Get("text"), reminds) {
					return &c.fault
				}
				return nil
			})
			w.lookAt(w.thursday())
			w.Slack.SetFault(nil)
			if got := len(w.reminders()); got != c.posts || w.count("followed where reminded_at is not null") != 0 {
				t.Errorf("%d reminders, want %d, and none is settled", got, c.posts)
			}
			w.serve()
			w.look(2 * time.Minute)
			w.reminded(1)
		})
	}
}

func TestACrashAfterTheReminderPostsNoSecondOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-42")
	w := newFollowed(t)
	w.rests("success")
	w.lookAt(w.thursday())
	w.reminded(1)
	w.exec("update followed set reminded_at = null")
	w.exec("update effects set state = 'started', result = null where key like 'merge-request-reminder:%'")
	w.serve()
	w.lookAgain()
	w.reminded(1)
}

func TestAReminderDoesNotComeBesideANewStatusMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-44")
	comment := func(w *followed) {
		w.hub.Say(w.app, 1, 2, "", "Nice", nil)
		w.touched(w.monday())
	}
	for name, c := range map[string]struct {
		settle func(w *followed)
		first  int
	}{
		"the deleted one is replaced": {func(w *followed) {
			w.rests("success")
			w.Slack.Delete(rig.Channel, w.shows("pipeline passed").TS)
			comment(w)
		}, 0},
		"the first one was missing": {func(w *followed) {
			w.apart()
			w.exec("update conversations set muted = true")
			w.rests("success")
			w.exec("update conversations set muted = false")
			comment(w)
		}, 0},
		"the one there is edited": {func(w *followed) {
			w.rests("success")
			comment(w)
		}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			c.settle(w)
			w.lookAt(w.thursday())
			w.shows("pipeline passed, 1 comment.")
			w.reminded(c.first)
			w.lookAgain()
			w.reminded(1)
		})
	}
}
