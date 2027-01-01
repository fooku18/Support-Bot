//go:build linux

package coding_test

import (
	"context"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (f *flow) steered(root string) bool {
	return f.count("conversations where thread_ts = $1 and steered", root) == 1
}

func (f *flow) mustSteer(root, when string, want bool) {
	f.T.Helper()
	if f.steered(root) != want {
		f.T.Errorf("%s the thread is steerable: %v, want %v", when, !want, want)
	}
}

func (f *flow) hearsReply(root, text string, mayChange bool) {
	f.T.Helper()
	before := len(f.requests())
	f.Say(rig.Colleague, root, text)
	rig.Eventually(f.T, "the request of "+text, func() bool { return len(f.requests()) > before })
	f.quiet(root)
	if q := f.requests()[before]; q.has("write_file") != mayChange {
		f.T.Errorf("the reply %q can change code: %v, want %v", text, !mayChange, mayChange)
	}
}

func TestAReplyOfAColleagueChangesTheMergeRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-52", "PLN-56")
	w := newFollowed(t)
	w.mustSteer(w.root, "after a publication", true)
	w.hearsReply(w.root, "let’s do option 1", true)
	w.published(2)
	if w.count("publications p join runs r on r.id = p.run_id where r.kind = $1 and r.user_id = $2", run.Steer, rig.Colleague) != 1 {
		t.Error("the colleague did not become the requester of the merge request")
	}
}

func TestWhatMakesAThreadSteerable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-52", "PLN-17")
	t.Run("a plan that asks", func(t *testing.T) {
		f := newFlow(t, planner(written))
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.mustSteer(root, "once a plan passed its checks", true)
	})
	t.Run("the planning model", func(t *testing.T) {
		hold := make(chan struct{})
		f := newFlow(t, func(q asked) move {
			if q.has("route_to_coding") {
				return move{tool: "route_to_coding"}
			}
			<-hold
			return says("late")
		})
		t.Cleanup(func() { close(hold) })
		f.models("sonnet", "opus", "")
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		rig.Eventually(t, "the route", func() bool { return f.count("routes") == 1 })
		f.mustSteer(root, "with the planning model", true)
	})
	t.Run("Create MR", func(t *testing.T) {
		f, root, answer := suggested(t)
		f.mustSteer(root, "after an answer", false)
		hold := make(chan struct{})
		t.Cleanup(func() { close(hold) })
		f.says(func(asked) move { <-hold; return says("late") })
		f.Press(rig.Colleague, answer, "Create MR")
		rig.Eventually(t, "the run of the press", func() bool { return f.count("runs") == 2 })
		f.mustSteer(root, "after Create MR", true)
	})
	t.Run("a tool that changes", func(t *testing.T) {
		w := newFollowed(t)
		w.Mention(rig.Requester, w.root, "stop")
		w.Told(rig.Requester, "Stopped.")
		w.mustSteer(w.root, "after stop", false)
		w.hearsReply(w.root, "round down", false)
		w.says(func(asked) move { return says("read") })
		w.Mention(rig.Requester, w.root, "what is this?")
		w.Posted(w.root, "read")
		w.quiet(w.root)
		w.mustSteer(w.root, "after a mention that changes nothing", false)
		w.says(written)
		w.Mention(rig.Requester, w.root, "round down")
		w.Posted(w.root, "changed")
		w.quiet(w.root)
		w.mustSteer(w.root, "after a change that was not published", true)
		w.hearsReply(w.root, "and the tax", true)
	})
	t.Run("a merge request that is reopened", func(t *testing.T) {
		w := newFollowed(t)
		w.has("success")
		w.look(0)
		turn := func(tool, did string) {
			w.says(func(q asked) move {
				if q.step == 0 {
					return move{tool: tool}
				}
				return says("done: " + q.last)
			})
			w.Mention(rig.Requester, w.root, "please "+tool)
			w.Posted(w.root, "done: "+did)
			w.quiet(w.root)
		}
		turn("close_merge_request", "Closed")
		w.look(5 * time.Minute)
		w.mustSteer(w.root, "after the merge request was closed", false)
		turn("reopen_merge_request", "Reopened")
		w.mustSteer(w.root, "after it was reopened", true)
		w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "closed", "closed_by": fakegitlab.Person(2, "reviewer")})
		w.look(5 * time.Minute)
		turn("reopen_merge_request", "Not reopened")
		w.mustSteer(w.root, "after a person closed it", false)
	})
}

func TestWhoDoesNotMakeAThreadSteerable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-52")
	w := newFollowed(t)
	w.halt()
	for name, c := range map[string]struct {
		kind, state string
		want        bool
	}{
		"a mention at work":            {run.Mention, "working", true},
		"a reply that steers":          {run.Steer, "working", true},
		"a mention that was stopped":   {run.Mention, "answered", false},
		"a mention that is over":       {run.Mention, "done", false},
		"an app":                       {run.BotMention, "working", false},
		"a repair":                     {run.Repair, "working", false},
		"a comment":                    {run.Comment, "working", false},
		"a reply that only reads":      {run.Reply, "working", false},
		"another try of somebody else": {run.AgainOther, "working", false},
	} {
		w.exec("update conversations set steered = false")
		w.exec("delete from runs where event_key = 'meanwhile'")
		w.another(c.kind, c.state)
		var id string
		w.Must(w.DB.QueryRow(t.Context(), "select id::text from runs where event_key = 'meanwhile'").Scan(&id))
		w.Must(w.DB.Tx(t.Context(), func(tx pgx.Tx) error { return run.MakeSteerable(t.Context(), tx, id) }))
		w.mustSteer(w.root, name+":", c.want)
	}
}

func TestStopDuringACallKeepsTheThreadClosed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-52", "PLN-53")
	for _, word := range []string{"stop", "cancel"} {
		t.Run(word, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.says(w.publisher("Round prices"))
			goOn := w.pushing(func() { w.Mention(rig.Requester, w.root, "one more thing") })
			w.mustSteer(w.root, "during the push", true)
			w.ends(word)
			w.mustSteer(w.root, "after "+word, false)
			goOn()
			w.quiet(w.root)
			w.mustSteer(w.root, "after the push", false)
			w.hearsReply(w.root, "round down", false)
		})
	}
}

func TestWhichCancelEndsTheSteering(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-53", "WCH-37", "CTL-22")
	w := newFollowed(t)
	w.halt()
	here := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: w.root, User: rig.Requester, Source: "9999999999.000001"}
	for name, c := range map[string]struct {
		kind, state, model, outcome string
		want                        bool
	}{
		"a mention at work":              {run.Mention, "waiting", "sonnet", "", false},
		"a reply that steers, at work":   {run.Steer, "waiting", "sonnet", "", false},
		"a mention that had not begun":   {run.Mention, "waiting", "", "", true},
		"Create MR that had not begun":   {run.Change, "waiting", "", "", false},
		"a repair":                       {run.Repair, "waiting", "sonnet", "", true},
		"a reply that only reads":        {run.Reply, "waiting", "sonnet", "", true},
		"a mention that stopped by then": {run.Mention, "done", "sonnet", "stopped", false},
		"a reply that steers and failed": {run.Steer, "done", "sonnet", "failed", false},
		"a repair that stopped by then":  {run.Repair, "done", "sonnet", "stopped", true},
	} {
		for how, end := range map[string]func(tx pgx.Tx) error{
			"cancel": func(tx pgx.Tx) error {
				thread, err := run.Lock(t.Context(), tx, here)
				if err != nil {
					return err
				}
				if r := thread.Unfinished(rig.Requester); r != nil {
					_, err = thread.Cancel(t.Context(), r, "Stopped.")
					return err
				}
				return thread.Drop(t.Context(), thread.Stopped(rig.Requester))
			},
			"deletion": func(tx pgx.Tx) error {
				_, err := run.Withdraw(t.Context(), tx, here)
				return err
			},
		} {
			w.exec("update conversations set steered = true")
			w.exec("delete from runs where event_key = 'meanwhile'")
			w.another(c.kind, c.state)
			w.exec("update runs set model = $1, source_ts = '9999999999.000001', retry = $2, outcome = $3 where event_key = 'meanwhile'", c.model, c.state == "done", c.outcome)
			w.Must(w.DB.Tx(context.Background(), end))
			w.mustSteer(w.root, name+", "+how+":", c.want)
		}
	}
	for _, retry := range []bool{false, true} {
		w.exec("update conversations set steered = true")
		w.exec("update runs set kind = $1, model = 'sonnet', state = 'done', outcome = 'answer', retry = $2 where event_key = 'meanwhile'", run.Mention, retry)
		w.Must(w.DB.Tx(context.Background(), func(tx pgx.Tx) error {
			_, err := run.Withdraw(t.Context(), tx, here)
			return err
		}))
		w.mustSteer(w.root, "after the deletion of a request with an answer", true)
	}
}

func TestTheLastMergeEndsTheSteering(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-54", "PLN-55")
	t.Run("the only one", func(t *testing.T) {
		w := newFollowed(t)
		w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"})
		w.look(5 * time.Minute)
		w.mustSteer(w.root, "after the merge", false)
		w.hearsReply(w.root, "round down", false)
		w.says(written)
		w.Mention(rig.Requester, w.root, "round down")
		w.Posted(w.root, "changed")
		w.quiet(w.root)
		w.mustSteer(w.root, "after a new request", true)
	})
	t.Run("one of two", func(t *testing.T) {
		w := newFollowed(t)
		w.twice()
		_, number, _ := strings.Cut(w.forge.ids["group/api"], ":")
		w.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
			if strings.Contains(c.Path, "/projects/"+number) {
				return &fakegitlab.Fault{Status: 503}
			}
			return nil
		})
		w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"})
		w.look(5 * time.Minute)
		if w.count("followed where ended = 'merged'") != 1 {
			t.Fatal("the merge was not seen")
		}
		w.mustSteer(w.root, "while another merge request is open", true)
		w.hub.SetFault(nil)
		w.look(5 * time.Minute)
		w.mustSteer(w.root, "after the end of the other one too", false)
	})
	for name, c := range map[string]struct {
		kind string
		want bool
	}{"a request that starts meanwhile": {run.Mention, true}, "a comment that starts meanwhile": {run.Comment, false}} {
		t.Run(name, func(t *testing.T) {
			w := newFollowed(t)
			w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"})
			w.stored()
			begins := sync.OnceFunc(func() { w.another(c.kind, "queued") })
			w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method == "chat.update" {
					begins()
				}
				return nil
			})
			w.Clock.Advance(5 * time.Minute)
			w.Must(w.follower.Pass(t.Context()))
			if w.count("followed where ended = 'merged'") != 1 || w.count("runs where event_key = 'meanwhile'") != 1 {
				t.Fatal("the merge was not seen while the request started")
			}
			w.mustSteer(w.root, "after the merge", c.want)
		})
	}
}

func TestAReopeningIsNotUndoneByWhatWasReadBefore(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-59")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	turn := func(tool, did string) {
		w.says(func(q asked) move {
			if q.step == 0 {
				return move{tool: tool}
			}
			return says("done: " + q.last)
		})
		w.Mention(rig.Requester, w.root, "please "+tool)
		w.Posted(w.root, "done: "+did)
		w.quiet(w.root)
	}
	turn("close_merge_request", "Closed")
	w.stored()
	hold, release := w.gate()
	read := make(chan struct{})
	first := sync.OnceFunc(func() { close(read) })
	w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		select {
		case <-read:
			return nil
		default:
		}
		if method != "chat.update" {
			return nil
		}
		first()
		return &fakeslack.Fault{Hold: hold}
	})
	w.Clock.Advance(5 * time.Minute)
	passed := make(chan error, 1)
	go func() { passed <- w.follower.Pass(context.Background()) }()
	rig.Eventually(t, "the look that saw it closed", func() bool {
		select {
		case <-read:
			return true
		default:
			return false
		}
	})
	turn("reopen_merge_request", "Reopened")
	release()
	w.Must(<-passed)
	if w.count("followed where ended = ''") != 1 {
		t.Error("the open merge request is no longer followed")
	}
	w.mustSteer(w.root, "after it was reopened", true)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "merged"})
	w.look(5 * time.Minute)
	if w.count("followed where ended = 'merged'") != 1 {
		t.Error("the merge was not seen")
	}
	w.mustSteer(w.root, "after the merge", false)
}

func TestAPressEndsTheDraftAfterTheSteering(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-53")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.Mention(rig.Colleague, w.root, "stop")
	w.Told(rig.Colleague, "Stopped.")
	w.accepts()
}

func TestAnybodyAnswersWhichWayToGoBeforeTheFirstPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-50")
	for about, open := range map[bool]string{true: "answered: one", false: ""} {
		f := newFlow(t, func(q asked) move {
			if q.step == 0 {
				return move{tool: "ask_user", in: object{"question": "Which one?", "options": []object{{"label": "one"}, {"label": "two"}}, "aboutChange": about}}
			}
			return says("RESULT " + q.last)
		})
		root := f.Mention(rig.Requester, "", "fix the price")
		question := f.Posted(root, "Which one?")
		f.waits(root)
		f.mustSteer(root, "before the first plan", false)
		f.Press(rig.Colleague, question, "one")
		if open == "" {
			f.Told(rig.Colleague, "Only the person who asked can answer this question.")
			continue
		}
		f.Posted(root, "RESULT", "<@"+rig.Colleague+"> "+open)
	}
}

func TestThePlannerKnowsWhoSteers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-58")
	for replies, want := range map[bool]string{
		true:  "everybody in this channel can steer the change with a plain reply in this thread, without mentioning you",
		false: "you act only on messages that mention you, apart from answers to your open question",
	} {
		f := newFlow(t, func(asked) move { return says("read") })
		f.Must(rig.Choose(t.Context(), f.Settings, rig.Channel, func(c *settings.Choices) { c.AutoReplies = replies }))
		f.Posted(f.Mention(rig.Requester, "", "fix the price"), "read")
		f.contains(f.requests()[0].system(), want, "name whoever other than the requester changed the direction")
	}
	w := newFollowed(t)
	all := w.requests()
	w.contains(all[len(all)-1].system(), "When somebody other than the requester changed the direction, name them here.")
}
