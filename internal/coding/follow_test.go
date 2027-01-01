//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakegit"
	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

type followed struct {
	*flow
	app      *fakegitlab.Project
	root     string
	pipeline int
}

func newFollowed(t *testing.T) *followed {
	t.Helper()
	b := newBench(t)
	b.free = false
	b.exec("delete from conversations")
	b.hub.AddUser(2, "reviewer", nil)
	w := &followed{flow: flowOn(b, nil), app: b.hub.Project("group/app"), pipeline: 700}
	w.planFirst = true
	w.says(planner(w.publisher("Round prices")))
	w.root = w.Mention(rig.Requester, "", "show cents in group/app")
	w.Press(rig.Requester, w.Posted(w.root, "Show prices"), "Build it")
	w.Posted(w.root, "published it")
	w.quiet(w.root)
	return w
}

func (w *followed) publisher(title string) func(q asked) move {
	return func(q asked) move {
		switch {
		case strings.HasPrefix(q.last, "Wrote "):
			return move{tool: "publish", in: change(object{"title": title})}
		case strings.HasPrefix(q.last, "Published "):
			return says(result("published it"))
		}
		return move{tool: "write_file", in: object{"path": "app/price.go", "content": fmt.Sprintf("changed by request %d\n", len(w.requests()))}}
	}
}

func result(first string) string {
	return "**" + first + "**\n**Works:** the price reads 1.50.\n**Not tested:** nothing."
}

func (w *followed) stored() {
	w.T.Helper()
	rig.Eventually(w.T, "the changes to be stored", func() bool { return w.count("sandboxes where name <> '' and used_at > saved_at") == 0 })
}

func (w *followed) look(after time.Duration) {
	w.T.Helper()
	w.stored()
	w.Clock.Advance(after)
	w.Must(w.follower.Pass(w.T.Context()))
	w.quiet(w.root)
}

func (w *followed) has(status string, jobs ...object) int {
	w.T.Helper()
	w.pipeline++
	in := make([]fakegitlab.Object, len(jobs))
	for i, job := range jobs {
		in[i] = fakegitlab.Object(job)
	}
	w.hub.SetPipeline(w.app, 1, fakegitlab.Object{"id": w.pipeline, "status": status, "web_url": fmt.Sprintf("https://gitlab.example.com/group/app/-/pipelines/%d", w.pipeline)}, in...)
	return w.pipeline
}

func (w *followed) becomes(status string) {
	w.T.Helper()
	w.hub.SetPipeline(w.app, 1, fakegitlab.Object{"id": w.pipeline, "status": status})
}

func failing(id int, name string) object {
	return object{"id": id, "name": name, "stage": "test", "status": "failed", "failure_reason": "script_failure", "web_url": fmt.Sprintf("https://gitlab.example.com/group/app/-/jobs/%d", id)}
}

func (w *followed) statuses() (out []fakeslack.Message) {
	for _, m := range w.Own(w.root) {
		if strings.Contains(string(m.Metadata), "lumi_merge_request") && !m.Deleted {
			out = append(out, m)
		}
	}
	return out
}

func (w *followed) shows(words ...string) fakeslack.Message {
	w.T.Helper()
	all := w.holding("group/app")
	if len(all) != 1 {
		w.T.Fatalf("%d messages show the state, want one", len(all))
	}
	w.contains(stateOf(all[0], "group/app"), words...)
	return all[0]
}

func (w *followed) holding(project string) (out []fakeslack.Message) {
	for _, m := range w.Own(w.root) {
		if !m.Deleted && (stateOf(m, project) != "" || len(w.buttonsOf(m, project)) > 0) {
			out = append(out, m)
		}
	}
	return out
}

func stateOf(m fakeslack.Message, project string) string {
	if strings.Contains(string(m.Metadata), "lumi_merge_request") {
		if text := bare(m); strings.HasPrefix(text, "Merge request "+project+"!") {
			return text
		}
		return ""
	}
	var blocks []struct {
		Type     string
		Elements []struct{ Text any }
	}
	json.Unmarshal(m.Blocks, &blocks)
	for _, b := range blocks {
		if b.Type != "context" {
			continue
		}
		text, _ := b.Elements[0].Text.(string)
		if text = slackLinks.ReplaceAllString(text, "$1"); strings.HasPrefix(text, "Merge request "+project+"!") {
			return text
		}
	}
	return ""
}

func (w *followed) buttonsOf(m fakeslack.Message, project string) (labels []string) {
	for _, b := range m.Buttons() {
		if b.BlockID == "ready_for_review:"+w.forge.ids[project] {
			labels = append(labels, b.Text)
		}
	}
	return labels
}

var (
	links      = regexp.MustCompile(`\[([^\[\]]+)\]\(https://[^()\s]+\)`)
	slackLinks = regexp.MustCompile(`<https://[^|>]+\|([^>]+)>`)
)

func bare(m fakeslack.Message) string { return links.ReplaceAllString(m.Text, "$1") }

func (w *followed) press(user, answer string) {
	w.T.Helper()
	before := len(w.Slack.Ephemerals(user))
	w.Press(user, w.shows(), "Ready for review")
	rig.Eventually(w.T, "the answer to the press", func() bool { return len(w.Slack.Ephemerals(user)) > before })
	w.contains(w.Slack.Ephemerals(user)[before].Plain(), answer)
}

func (w *followed) accepts() {
	w.T.Helper()
	w.press(rig.Colleague, "Marking it as ready.")
	w.look(0)
}

func (w *followed) apart() {
	w.T.Helper()
	w.Slack.Delete(rig.Channel, w.shows().TS)
}

func (w *followed) news() (out []string) {
	for _, m := range w.Own(w.root) {
		if strings.Contains(string(m.Metadata), "lumi_news") {
			out = append(out, bare(m))
		}
	}
	return out
}

func (w *followed) silent() {
	w.T.Helper()
	if got := w.news(); len(got) > 0 {
		w.T.Errorf("the thread was told %q", got)
	}
}

func (w *followed) once(words ...string) {
	w.T.Helper()
	got := w.news()
	if len(got) != 1 {
		w.T.Fatalf("%d messages, want one: %q", len(got), got)
	}
	w.contains(got[0], words...)
}

func (w *followed) runs(kind string) int {
	w.T.Helper()
	return w.count("runs where kind = $1", kind)
}

func (w *followed) request() fakegitlab.Object {
	w.T.Helper()
	return w.hub.Requests(w.app)[0]
}

func TestOneMessageShowsWhereAMergeRequestStands(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-6", "WCH-11")
	w := newFollowed(t)
	if m := w.request(); m["title"] != "Draft: Round prices" || m["draft"] != true {
		t.Errorf("the merge request opens as %q", m["title"])
	}
	w.has("running")
	w.look(0)
	first := w.shows("Merge request group/app!1: draft, pipeline running, 0 comments.")
	w.contains(string(first.Blocks), "https://gitlab.example.com/group/app/-/merge_requests/1")
	w.becomes("success")
	w.serve()
	w.look(time.Minute)
	if now := w.shows("draft, pipeline passed", "CI passed: pipeline 701 succeeded on"); now.TS != first.TS {
		t.Error("the state came in another message")
	}
	w.look(5 * time.Minute)
	if m := w.request(); m["draft"] != true || w.puts() != 0 {
		t.Error("the draft ended although nobody pressed")
	}
	w.accepts()
	if now := w.shows("ready for review, pipeline passed", "CI passed: pipeline 701 succeeded on", "Marked as ready by <@"+rig.Colleague+">."); now.TS != first.TS {
		t.Error("the state came in another message")
	}
	if m := w.request(); m["title"] != "Round prices" || m["draft"] != false {
		t.Errorf("after the pipeline passed the merge request is %q", m["title"])
	}
	w.silent()
	w.Slack.Delete(rig.Channel, first.TS)
	w.hub.Say(w.app, 1, 2, "", "Nice", nil)
	w.look(5 * time.Minute)
	w.shows("ready for review, pipeline passed, 1 comment.")
}

func TestALostAnswerOfSlackMakesNoSecondStatusMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-32")
	w := newFollowed(t)
	w.apart()
	w.has("running")
	lost := 0
	w.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.Contains(p.Get("metadata"), "lumi_merge_request") {
			lost++
			return &fakeslack.Fault{Status: 502, AfterEffect: true}
		}
		return nil
	})
	w.look(0)
	w.Slack.SetFault(nil)
	if lost != 1 {
		t.Fatalf("%d posts, want one", lost)
	}
	w.serve()
	w.becomes("pending")
	w.look(time.Minute)
	w.look(time.Minute)
	w.shows("pipeline pending")
}

func TestAStatusMessageSlackRefusesComesInAPlainerForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1")
	w := newFollowed(t)
	w.apart()
	w.has("running")
	refuse := func(method string, p url.Values) *fakeslack.Fault {
		if method != "chat.postMessage" && method != "chat.update" || p.Get("blocks") == "" || !strings.Contains(p.Get("text"), "Merge request") {
			return nil
		}
		return &fakeslack.Fault{Error: "invalid_blocks"}
	}
	w.Slack.SetFault(refuse)
	w.look(0)
	first := w.shows("pipeline running")
	for _, step := range []struct {
		status string
		fault  func(string, url.Values) *fakeslack.Fault
	}{{"pending", refuse}, {"running", nil}, {"pending", refuse}} {
		w.Slack.SetFault(step.fault)
		w.becomes(step.status)
		w.look(time.Minute)
		if now := w.shows("pipeline " + step.status); now.TS != first.TS || (len(now.Blocks) > 0) != (step.fault == nil) {
			t.Errorf("the message %s became %s with the blocks %s", first.TS, now.TS, now.Blocks)
		}
	}
}

func TestOnlyThePipelineOfTheLastPublicationCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-5")
	w := newFollowed(t)
	w.has("success")
	w.hub.SetPipeline(w.app, 1, fakegitlab.Object{"id": 701, "sha": fakegitlab.SHA(3)})
	w.look(0)
	w.shows("draft, 0 comments")
	merged := fakegitlab.Object{"id": 702, "status": "failed", "sha": fakegitlab.SHA(4), "ref": "refs/merge-requests/1/merge", "created_at": time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)}
	w.hub.SetPipeline(w.app, 1, merged)
	w.look(time.Minute)
	w.shows("draft, 0 comments")
	w.hub.SetPipeline(w.app, 1, fakegitlab.Object{"id": 703, "status": "success", "sha": fakegitlab.SHA(5), "ref": "refs/merge-requests/1/merge"})
	w.look(time.Minute)
	w.accepts()
	w.shows("ready for review, pipeline passed", "pipeline 703 succeeded")
	earlier := w.headOf()
	w.again("one more thing", 2)
	now := time.Now().UTC().Format(time.RFC3339)
	for _, c := range []struct {
		id, on, status, shows string
	}{
		{fakegitlab.SHA(6), earlier, "canceled", "ready for review, 0 comments"},
		{fakegitlab.SHA(7), w.headOf(), "running", "ready for review, pipeline running"},
	} {
		w.hub.SetCommit(w.app, fakegitlab.Object{"id": c.id, "parent_ids": []string{fakegitlab.SHA(1), c.on}})
		w.pipeline++
		w.hub.SetPipeline(w.app, 1, fakegitlab.Object{"id": 710 + w.pipeline, "status": c.status, "sha": c.id, "ref": "refs/merge-requests/1/merge", "created_at": now})
		w.look(time.Minute)
		w.shows(c.shows)
	}
	w.silent()
}

func (w *followed) again(text string, commits int) {
	w.T.Helper()
	w.Mention(rig.Requester, w.root, text)
	rig.Eventually(w.T, "another publication", func() bool { return len(strings.Fields(w.git())) == commits })
	w.quiet(w.root)
}

func TestAMergeRequestWithoutItsCommitIsReadAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-32")
	w := newFollowed(t)
	w.has("running")
	w.hub.Freeze(w.app, 1, true)
	head := w.request()["sha"]
	w.hub.Edit(w.app, 1, fakegitlab.Object{"sha": nil})
	w.look(0)
	if n := len(w.statuses()); n != 0 {
		t.Errorf("%d status messages say something about a commit nobody named", n)
	}
	w.hub.Edit(w.app, 1, fakegitlab.Object{"sha": head})
	w.look(time.Minute)
	w.shows("draft, pipeline running")
}

func TestWhatOnlyAPersonCanSettleIsToldOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-7", "WCH-30")
	w := newFollowed(t)
	many := make([]object, 11)
	for i := range many {
		many[i] = failing(i+1, fmt.Sprintf("unit %d", i))
	}
	other := func(change object) object {
		job := failing(40, "build")
		for name, value := range change {
			job[name] = value
		}
		return job
	}
	told := 0
	expect := func(words ...string) {
		t.Helper()
		told++
		w.look(5 * time.Minute)
		w.look(5 * time.Minute)
		got := w.news()
		if len(got) != told {
			t.Fatalf("%d messages, want %d; the last is %q", len(got), told, got[len(got)-1])
		}
		w.contains(got[told-1], append(words, "group/app!1", "A person must act: ", "stays a draft")...)
		w.shows(words...)
	}
	w.has("manual")
	expect("waits for a manual job")
	w.has("canceled")
	expect("was canceled")
	w.serve()
	w.has("skipped")
	expect("was skipped")
	w.has("failed")
	expect("failed outside its jobs")
	w.has("failed", many...)
	expect("failed in more than 10 jobs")
	w.has("failed", other(object{"name": "ship <!here> *it*", "stage": "deploy"}))
	expect("in the job `ship", "which deploys or releases")
	if last := w.news()[told-1]; strings.Contains(last, "<!here>") {
		t.Errorf("a job name calls the channel: %s", last)
	}
	w.has("failed", other(object{"failure_reason": "runner_system_failure"}))
	expect("in the job `build` (`runner_system_failure`)", "Its script did not fail")
	w.has("running")
	w.look(5 * time.Minute)
	w.Clock.Advance(24 * time.Hour)
	expect("has no result 24 hours after the last publication")
	if w.runs("repair") != 0 {
		t.Error("a repair was started")
	}
}

func TestAPipelineThatNeverStartsIsToldOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-7", "WCH-10")
	w := newFollowed(t)
	w.hub.SetBranchPipeline(w.app, "main", fakegitlab.Object{"id": 5, "status": "success", "sha": fakegitlab.SHA(1)})
	w.look(3 * time.Minute)
	w.silent()
	w.shows("draft, 0 comments")
	w.look(30 * time.Minute)
	w.look(5 * time.Minute)
	w.once("No pipeline started for", "group/app!1", "within 30 minutes")
}

func TestAProjectWithoutPipelinesMissesNone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-10", "WCH-11")
	w := newFollowed(t)
	w.look(0)
	w.shows("draft")
	w.look(3 * time.Minute)
	w.accepts()
	w.shows("ready for review")
	w.look(time.Hour)
	w.silent()
	if w.request()["draft"] != false {
		t.Error("it stays a draft for ever")
	}
}

func TestAPushOfSomebodyElseEndsTheRepairs(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-9")
	w := newFollowed(t)
	w.forge.git.Commit("group/app", w.request()["source_branch"].(string), map[string]string{"x": "x"})
	w.has("failed", failing(1, "test"))
	w.look(0)
	w.shows("Somebody else pushed to `support-agent/", "I repair nothing until this thread publishes again.")
	w.silent()
	if w.runs("repair") != 0 {
		t.Error("the bot repairs what somebody else pushed")
	}
}

func TestADraftThatAPersonMadeStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-11")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.accepts()
	w.shows("ready for review")
	w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Draft: Round prices", "draft": true})
	w.Mention(rig.Requester, w.root, "one more thing")
	rig.Eventually(t, "a second publication", func() bool { return len(strings.Fields(w.git())) == 2 })
	w.quiet(w.root)
	w.has("success")
	w.look(time.Minute)
	w.shows("draft, pipeline passed")
	if w.request()["draft"] != true {
		t.Error("the bot ended the draft of a person")
	}
	w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Round prices", "draft": false})
	w.Mention(rig.Requester, w.root, "and another")
	rig.Eventually(t, "a third publication", func() bool { return len(strings.Fields(w.git())) == 3 })
	w.quiet(w.root)
	if w.request()["draft"] != false {
		t.Error("a merge request that was ready became a draft again")
	}
}

func TestADraftThatAPersonBeginsAgainStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-11")
	w := newFollowed(t)
	w.has("running")
	w.look(0)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Round prices", "draft": false})
	w.look(time.Minute)
	w.shows("ready for review, pipeline running")
	w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Draft: Round prices", "draft": true})
	w.becomes("success")
	w.look(time.Minute)
	w.shows("draft, pipeline passed")
	if w.request()["draft"] != true || w.puts() != 0 {
		t.Error("the bot ended the draft of a person")
	}
}

func (w *followed) git() string {
	return w.forge.git.In("group/app", "git log --format=%H main.."+w.request()["source_branch"].(string))
}

func (w *followed) reads() int {
	return len(slices.DeleteFunc(w.hub.Calls(), func(c fakegitlab.Call) bool { return strings.HasSuffix(c.Path, "/todos") }))
}

func (w *followed) puts() int {
	return len(slices.DeleteFunc(w.hub.Calls(), func(c fakegitlab.Call) bool { return c.Method != "PUT" }))
}

func (w *followed) pass() error { return w.follower.Pass(context.Background()) }

func TestReviewersAreAskedWhenItIsReady(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-12")
	w := newFollowed(t)
	for id, name := range map[int]string{31: "first", 32: "second", 33: "earlier"} {
		w.hub.AddUser(id, name, nil)
		w.hub.SetMember(w.app, id, fakegitlab.Object{"access_level": 30, "state": "active"})
	}
	made, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "Reviewed", map[string]any{"host": fakegitlab.Host, "reviewers": []string{"first", "Second", "nobody"}}, settings.Credential{"token": fakegit.Password})
	w.Must(err)
	w.connect(made.ID)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"reviewers": []fakegitlab.Object{fakegitlab.Person(33, "earlier")}})
	w.has("success")
	w.look(0)
	w.accepts()
	var names []string
	for _, r := range w.request()["reviewers"].([]fakegitlab.Object) {
		names = append(names, r["username"].(string))
	}
	slices.Sort(names)
	if got := strings.Join(names, " "); got != "earlier first second" {
		t.Errorf("asked for a review: %s", got)
	}
	w.shows("Marked as ready by <@" + rig.Colleague + ">; asked for a review: `@Second, @first`.")
	w.look(5 * time.Minute)
	w.once("GitLab did not ask `@nobody`", "A person must act: request that review.")
}

func TestARefusedEndOfTheDraftIsToldOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-13", "WCH-30")
	w := newFollowed(t)
	w.has("success")
	w.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
		if c.Method == "PUT" {
			return &fakegitlab.Fault{Status: 403, Body: `{"message":"403 <!here> <@U0E2EP0001> *no* [look](https://example.com)"}`}
		}
		return nil
	})
	w.look(0)
	w.accepts()
	w.look(5 * time.Minute)
	w.serve()
	w.look(5 * time.Minute)
	w.once("group/app!1 is still a draft: GitLab refused it (HTTP 403)", "A person must act: mark it as ready in GitLab.")
	w.shows("draft, pipeline passed")
	for _, m := range w.Own(w.root) {
		for _, active := range []string{"<!here>", "<@U", " *no*", " [look]("} {
			if strings.Contains(m.Text, active) {
				t.Errorf("text of GitLab does more than say something: %s", m.Text)
			}
		}
		if state := stateOf(m, "group/app"); strings.Contains(state, "*") || strings.Contains(state, "<") {
			t.Errorf("text of GitLab looks like formatting in %s", state)
		}
	}
}

func TestTheEndOfTheDraftWaitsForTheRateLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-13")
	w := newFollowed(t)
	w.has("success")
	w.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
		if c.Method == "PUT" {
			return &fakegitlab.Fault{Status: 429, Body: `{"message":"429 Too Many Requests"}`}
		}
		return nil
	})
	w.look(0)
	w.accepts()
	w.hub.SetFault(nil)
	w.look(time.Minute)
	w.shows("ready for review, pipeline passed", "Marked as ready by")
	w.silent()
}

func TestAnUnansweredEndOfTheDraftIsLookedAtFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-13", "WCH-32")
	w := newFollowed(t)
	w.has("success")
	w.hub.SetLost(func(c fakegitlab.Call, done bool) bool { return c.Method == "PUT" && done })
	w.look(0)
	w.accepts()
	w.hub.SetLost(nil)
	if n := w.puts(); n != 1 {
		t.Fatalf("%d updates, want one", n)
	}
	w.look(time.Minute)
	if n := w.puts(); n != 1 {
		t.Errorf("%d updates after a lost answer, want one", n)
	}
	w.shows("ready for review, pipeline passed", "Marked as ready by")
	w.silent()
}

func TestATitleSavedInBetweenStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-13")
	w := newFollowed(t)
	w.has("success")
	late := sync.OnceFunc(func() { w.hub.Edit(w.app, 1, fakegitlab.Object{"title": "Draft: A better title"}) })
	w.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "PUT" && !done {
			late()
		}
		return false
	})
	w.look(0)
	w.accepts()
	w.look(time.Minute)
	if m := w.request(); m["title"] != "A better title" || m["draft"] != false {
		t.Errorf("the merge request is %q", m["title"])
	}
	w.silent()
}

func TestTheEndOfAMergeRequestIsToldOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-3")
	for state, words := range map[string]string{"merged": "The merge request group/app!1 was merged.", "closed": "The merge request group/app!1 was closed."} {
		t.Run(state, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			w.has("success")
			w.look(0)
			w.hub.Edit(w.app, 1, fakegitlab.Object{"state": state, "closed_by": fakegitlab.Person(2, "reviewer")})
			w.look(5 * time.Minute)
			w.once(words)
			w.shows(state + ", pipeline passed")
			before := w.reads()
			w.look(24 * time.Hour)
			w.once(words)
			if after := w.reads(); after != before {
				t.Error("it is followed on")
			}
		})
	}
}

func TestAMergeRequestTheThreadClosedIsNotAnnouncedAndCanComeBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-3")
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
		w.Posted(w.root, "done: "+did+" the merge request !1")
		w.quiet(w.root)
	}
	turn("close_merge_request", "Closed")
	w.look(5 * time.Minute)
	w.shows("closed")
	w.silent()
	turn("reopen_merge_request", "Reopened")
	w.has("canceled")
	w.look(5 * time.Minute)
	w.shows("draft, pipeline canceled")
	w.once("was canceled")
}

func TestAMergeRequestAPersonReopenedIsFollowedFromTheNextPublication(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-3")
	w := newFollowed(t)
	w.has("success")
	w.look(0)
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "closed", "closed_by": fakegitlab.Person(2, "reviewer")})
	w.look(5 * time.Minute)
	w.once("The merge request group/app!1 was closed.")
	w.hub.Edit(w.app, 1, fakegitlab.Object{"state": "opened", "closed_by": nil})
	w.again("one more thing", 2)
	w.has("failed", failing(1, "test"))
	w.look(0)
	w.published(3)
	w.contains(w.begun().last, "repair 1 of 3")
}

func TestNothingHappensWhileARequestWorks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-4")
	w := newFollowed(t)
	hold := make(chan struct{})
	w.says(func(asked) move { <-hold; return says("done with it") })
	w.Mention(rig.Requester, w.root, "what is this?")
	rig.Eventually(t, "the request", func() bool { return w.count("runs where state = 'working'") == 1 })
	w.has("manual")
	before := w.reads()
	w.Must(w.pass())
	if w.reads() != before || len(w.statuses()) != 0 {
		t.Error("the bot looked or posted beside a request")
	}
	close(hold)
	w.Posted(w.root, "done with it")
	w.quiet(w.root)
	w.look(0)
	w.once("waits for a manual job")
}

func TestHowOftenItLooks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-2")
	w := newFollowed(t)
	looked := func(after time.Duration) bool {
		t.Helper()
		before := w.reads()
		w.look(after)
		return w.reads() > before
	}
	every := func(d time.Duration) {
		t.Helper()
		if looked(d - 5*time.Second) {
			t.Errorf("looked before %s were over", d)
		}
		if !looked(10 * time.Second) {
			t.Errorf("did not look after %s", d)
		}
	}
	w.has("running")
	w.look(0)
	every(time.Minute)
	w.becomes("success")
	w.look(time.Minute)
	every(5 * time.Minute)
	w.look(8 * 24 * time.Hour)
	every(time.Hour)
	if looked(90 * 24 * time.Hour) {
		t.Error("it is followed for ever")
	}
}

func TestTheNextRequestKnowsWhatWasTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-34")
	w := newFollowed(t)
	w.has("manual")
	w.look(0)
	w.once("waits for a manual job")
	w.says(func(asked) move { return says("It means this.") })
	w.Mention(rig.Requester, w.root, "what does that mean?")
	w.Posted(w.root, "It means this.")
	all := w.requests()
	w.contains(all[len(all)-1].last, "what does that mean?", "waits for a manual job")
}
