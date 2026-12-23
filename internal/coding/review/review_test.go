package review_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/coding/publish"
	"lumi/internal/coding/review"
	"lumi/internal/effect"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type object = fakegitlab.Object

const (
	address = "https://" + fakegitlab.Host + "/group/project/-/merge_requests/7"
	head    = "8888888888888888888888888888888888888888"
	other   = "9999999999999999999999999999999999999999"
	started = "The requester started the review."
	diff    = "@@ -10,4 +10,5 @@ func total\n \tsum := 0\n-\tfor i := 0; i < len(all); i++ {\n+\tfor i := range all {\n+\t\tcheck(all[i])\n \t\tsum += all[i]\n \t}\n" +
		"@@ -40,3 +41,3 @@ func rest\n \t}\n-\treturn sum\n+\treturn sum + 1\n }\n"
)

type desk struct {
	*house.House
	gitlab  *fakegitlab.GitLab
	project *fakegitlab.Project
}

func newDesk(t *testing.T) *desk {
	t.Helper()
	d := &desk{House: house.New(t), gitlab: fakegitlab.New()}
	server := httptest.NewTLSServer(d.gitlab.Handler())
	t.Cleanup(server.Close)
	d.gitlab.SetToken(fakegitlab.Token, "api")
	connection, err := rig.Connect(t.Context(), d.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegitlab.Token})
	d.Must(err)
	d.use(connection.ID)
	d.project = d.gitlab.Add(&fakegitlab.Project{Data: object{"path_with_namespace": "group/project"}, Under: map[string][]object{}})
	d.request(7, nil)
	reviews := review.New(review.Config{
		DB: d.DB, GitLab: &publish.GitLab{Settings: d.Settings, Web: server.Client()}, Effects: effect.New(d.DB), Log: d.Log, Now: d.Clock.Now, Sleep: d.Clock.Sleep,
	})
	d.Tools = func(r run.Run) []tool.Tool {
		offered, err := reviews.Offer(context.Background(), r, settings.Channel{})
		if err != nil {
			t.Error(err)
		}
		return offered.Tools
	}
	d.Aside = reviews.Aside
	return d
}

func (d *desk) turnOff() {
	d.T.Helper()
	d.use("")
}

func (d *desk) use(connection string) {
	d.T.Helper()
	_, err := d.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{gitlabtool.Kind.Name: connection})
	d.Must(err)
}

func (d *desk) request(number int, change object) {
	given := object{"iid": number, "sha": head, "diff_refs": object{"base_sha": strings.Repeat("1", 40), "start_sha": strings.Repeat("2", 40), "head_sha": head}}
	for name, value := range change {
		given[name] = value
	}
	d.project.MergeRequests = append(d.project.MergeRequests, fakegitlab.MergeRequest(given))
	d.project.Under[fmt.Sprintf("merge_requests/%d/diffs", number)] = []object{
		fakegitlab.Diff(object{"new_path": "app/total.go", "diff": diff}),
		fakegitlab.Diff(object{"new_path": "app/new.go", "old_path": "app/old.go", "renamed_file": true, "diff": diff}),
		fakegitlab.Diff(object{"new_path": "app/large.go", "too_large": true}),
		fakegitlab.Diff(object{"new_path": "app/.env", "diff": "@@ -0,0 +1 @@\n+KEY=1\n"}),
	}
}

type at struct {
	Path string `json:"path"`
	Side string `json:"side"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

type point struct {
	Body string `json:"body"`
	Line *at    `json:"line,omitempty"`
}

func confirm(urls ...string) string {
	return "STUB_TOOL confirm_review " + written(map[string]any{"merge_requests": urls})
}

func comment(url, commit string, points ...point) string {
	return "STUB_TOOL comment_on_merge_request " + written(map[string]any{"merge_request": url, "head_sha": commit, "comments": points})
}

func written(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(raw)
}

func (d *desk) review(lines ...string) (root string) {
	d.T.Helper()
	root = d.Mention(rig.Requester, "", strings.Join(append([]string{confirm(address)}, lines...), "\n"))
	d.start(root)
	return root
}

func (d *desk) start(root string) {
	d.T.Helper()
	d.press(rig.Requester, d.Posted(root, "Start the review?"))
}

func (d *desk) press(user string, m fakeslack.Message) {
	d.T.Helper()
	i := slices.IndexFunc(m.Buttons(), func(b fakeslack.Button) bool { return b.Text == "Start review" })
	if i < 0 {
		d.T.Fatalf("no button: %s", m.Plain())
	}
	d.Slack.Click(user, rig.Channel, m.TS, m.Buttons()[i])
}

func (d *desk) comments(number int) []object { return d.gitlab.Discussion(d.project, number, "") }

func (d *desk) holds(number, count int, words ...string) {
	d.T.Helper()
	d.Idle()
	all := d.comments(number)
	if len(all) != count {
		d.T.Errorf("!%d has %d comments, want %d: %v", number, len(all), count, all)
	}
	for _, w := range words {
		if !strings.Contains(fmt.Sprint(all), w) {
			d.T.Errorf("!%d lacks %q: %v", number, w, all)
		}
	}
}

func (d *desk) writes() (paths []string) {
	for _, c := range d.gitlab.Calls() {
		if c.Method != "GET" {
			paths = append(paths, c.Method+" "+c.Path)
		}
	}
	return paths
}

func general(n int) (all []point) {
	for i := range n {
		all = append(all, point{Body: fmt.Sprint("Point ", i+1, ".")})
	}
	return all
}

func TestAReviewBecomesComments(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-1", "REV-3", "REV-4", "REV-9", "REV-14")
	d := newDesk(t)
	const secret = "glpat-" + "SYNTHETIC0123456789ab"
	root := d.Mention(rig.Requester, "", strings.Join([]string{"Review it.", confirm(address, address+"/diffs#note_1"), comment(address, head,
		point{"The last element is counted twice.", &at{"app/total.go", "new", 43, "\treturn sum + 1  "}},
		point{"This checked the length.", &at{"app/total.go", "old", 31, "\tfor i := 0; i < len(all); i++ {"}},
		point{"Why here?", &at{"app/new.go", "new", 13, "\t\tsum += all[i]"}},
		point{"The end.", &at{"app/total.go", "new", 43, "}"}},
		point{"@team, see &#64;colleague.\n/merge\n  /approve\nThe key is " + secret, nil},
	)}, "\n"))
	card := d.Posted(root, "Start the review?", address, "A comment on a code line can block the merge until someone resolves it.")
	if n := strings.Count(card.Text, address+"]"); n != 1 || len(card.Buttons()) != 1 || card.Buttons()[0].Text != "Start review" {
		t.Errorf("card: %s, buttons %v", card.Plain(), card.Buttons())
	}
	if len(d.gitlab.Calls()) != 0 {
		t.Errorf("GitLab was read before the button: %v", d.gitlab.Calls())
	}
	d.press(rig.Requester, card)
	answer := d.Posted(root, started, `"merge_request":"`+address+`"`).Text
	d.holds(7, 5)
	if n := strings.Count(answer, `"outcome":"posted","link":"`+address+"#note_"); n != 5 {
		t.Errorf("%d posted: %s", n, answer)
	}
	var places []string
	for _, c := range d.comments(7) {
		place := "-"
		if p, _ := c["position"].(object); p != nil {
			place = fmt.Sprint(p["new_path"], " ", p["old_line"], " ", p["new_line"], " ", p["head_sha"] == head)
		}
		places = append(places, place)
	}
	if want := []string{"app/total.go <nil> 42 true", "app/total.go 11 <nil> true", "app/new.go 12 13 true", "app/total.go 42 43 true", "-"}; !slices.Equal(places, want) {
		t.Errorf("places %q, want %q", places, want)
	}
	body := d.comments(7)[4]["body"].(string)
	if len(d.gitlab.Notified()) != 0 || len(d.gitlab.Commands()) != 0 || strings.Contains(body, secret) || !house.Has(body, "team, see", "/approve", "[redacted]") {
		t.Errorf("notified %v, commands %v, body %q", d.gitlab.Notified(), d.gitlab.Commands(), body)
	}
	for _, path := range d.writes() {
		if !strings.HasSuffix(path, "/merge_requests/7/discussions") && !strings.HasSuffix(path, "/merge_requests/7/notes") {
			t.Errorf("the review wrote %s", path)
		}
	}
}

func TestOnlyThePressOfTheRequesterStartsAReview(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-2")
	d := newDesk(t)
	root := d.Mention(rig.Requester, "", confirm(address)+"\n"+comment(address, head, general(1)...))
	card := d.Posted(root, "Start the review?")
	d.press(rig.Colleague, card)
	d.Told(rig.Colleague, "Only the person who asked can answer this question.")
	d.Say(rig.Requester, root, "Start review")
	d.Posted(root, "No review was started: only the requester's own click on Start review starts it.", "(untrusted text): Start review", "the requester did not start a review")
	d.press(rig.Requester, card)
	d.holds(7, 0)
}

func TestACallIsPostedWholeOrNotAtAll(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-4", "REV-5")
	d := newDesk(t)
	good := point{"Good.", &at{"app/total.go", "new", 12, "\t\tcheck(all[i])"}}
	root := d.review(comment(address, head, good,
		point{"Too far.", &at{"app/total.go", "new", 63, "\treturn sum + 1"}},
		point{"No letter.", &at{"app/total.go", "new", 44, "}"}},
		point{"Another text.", &at{"app/total.go", "new", 42, "\treturn sum"}},
		point{"Another file.", &at{"app/none.go", "new", 1, "x"}},
		point{"Large.", &at{"app/large.go", "new", 1, "x"}},
		point{"Sensitive.", &at{"app/.env", "new", 1, "KEY=1"}},
		point{strings.Repeat("x", 2001), nil},
		point{" ", nil},
		point{"Old name.", &at{"app/old.go", "new", 10, "\tsum := 0"}},
	))
	answer := d.Posted(root, "nothing was posted. Correct these comments",
		"comment 2: no line with this text within 20 lines", "comment 3: the named line does not have this text", "comment 4: no line with this text", "comment 5: the file is not in the diff",
		"comment 6: GitLab does not show the diff", "comment 7: the diff of a sensitive file", "comment 8: it has 2001 characters, more than 2000", "comment 9: it is empty", "comment 10: the file is not in the diff on this side").Plain()
	if strings.Contains(answer, "comment 1:") {
		t.Errorf("the good comment is refused: %s", answer)
	}
	d.holds(7, 0)
}

func TestWhichMergeRequestsGetComments(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-6")
	d := newDesk(t)
	for i, c := range []struct {
		change object
		head   string
		says   string
	}{
		{object{"state": "merged"}, head, "the merge request is merged"},
		{object{"state": "closed"}, head, "the merge request is closed"},
		{object{"source_project_id": 82}, head, "the merge request comes from a fork"},
		{object{"sha": other}, head, "the merge request has another head commit than the reviewed one"},
		{nil, other, "the merge request has another head commit than the reviewed one"},
	} {
		number := 20 + i
		d.request(number, c.change)
		url := strings.Replace(address, "/7", fmt.Sprint("/", number), 1)
		root := d.Mention(rig.Requester, "", confirm(url)+"\n"+comment(url, c.head, general(1)...))
		d.start(root)
		d.Posted(root, started, "nothing was posted: "+c.says, "put the points in your Slack answer")
		d.holds(number, 0)
	}
	d.request(8, nil)
	root := d.review(comment(strings.Replace(address, "/7", "/8", 1), head, general(1)...))
	d.Posted(root, "nothing was posted: the requester did not start a review of ")
	d.holds(8, 0)
	root = d.Mention(rig.Requester, "", confirm("https://other.example.com/group/project/-/merge_requests/7", "http://"+address[8:]))
	d.Posted(root, "this channel's GitLab is "+fakegitlab.Host+", not other.example.com", "this is not the URL of a merge request: http://")
}

func TestOneReviewPerCommit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-7")
	d := newDesk(t)
	d.gitlab.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
		if c.Method == "POST" {
			return &fakegitlab.Fault{Status: 403, Body: `{"message":"403 Forbidden"}`}
		}
		return nil
	})
	d.Posted(d.review(comment(address, head, general(2)...)), `"comment":2,"outcome":"failed","reason":"GitLab refused it (HTTP 403)`, "Put each failed, uncertain or not posted point itself in your Slack answer")
	d.gitlab.SetFault(nil)
	d.Posted(d.review(comment(address, head, general(2)...)), `"comment":2,"outcome":"posted"`)
	d.Posted(d.review(comment(address, head, point{Body: "Another one."})), "nothing was posted: an earlier review may already have commented on this version", address)
	d.holds(7, 2, "Point 1.", "Point 2.")
	d.gitlab.Edit(d.project, 7, object{"sha": other, "diff_refs": object{"base_sha": head, "start_sha": head, "head_sha": other}})
	d.Posted(d.review(comment(address, other, point{Body: "Another one."})), `"outcome":"posted"`)
	d.holds(7, 3, "Another one.")
}

func TestACommentIsSentOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-8")
	d := newDesk(t)
	lose := func(when bool) {
		d.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool { return c.Method == "POST" && done == when })
	}
	lose(true)
	d.Posted(d.review(comment(address, head, general(2)...)), `"comment":1,"outcome":"posted"`, `"comment":2,"outcome":"posted"`)
	d.holds(7, 2)
	d.request(8, nil)
	lose(false)
	eight := strings.Replace(address, "/7", "/8", 1)
	root := d.Mention(rig.Requester, "", confirm(eight)+"\n"+comment(eight, head, general(1)...))
	d.start(root)
	d.Posted(root, `"outcome":"uncertain","reason":"GitLab did not confirm it"`, "Say of an uncertain one that it may already be on the merge request")
	d.holds(8, 0)
}

func TestARestartRepeatsNoComment(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-8")
	d := newDesk(t)
	reached, stopping := make(chan struct{}), d.Stopping
	sent := 0
	d.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "POST" && done {
			if sent++; sent == 2 {
				close(reached)
				<-stopping
				return true
			}
		}
		return false
	})
	root := d.review(comment(address, head, general(3)...))
	<-reached
	d.Stop()
	d.gitlab.SetLost(nil)
	d.Start()
	d.Posted(root, `"comment":1,"outcome":"posted"`, `"comment":2,"outcome":"posted"`, `"comment":3,"outcome":"posted"`)
	d.holds(7, 3)
}

func TestAfterARestartNobodyHearsThatNothingWasPosted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-21")
	d := newDesk(t)
	reached, stopping := make(chan struct{}), d.Stopping
	d.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "POST" && done {
			close(reached)
			<-stopping
			return true
		}
		return false
	})
	root := d.review(comment(address, head, general(3)...))
	<-reached
	d.Stop()
	d.gitlab.SetLost(nil)
	d.gitlab.Edit(d.project, 7, object{"sha": other, "diff_refs": object{"base_sha": head, "start_sha": head, "head_sha": other}})
	d.Start()
	d.Posted(root, "nothing more was posted: the merge request has another head commit than the reviewed one. Points of this call may already be on the merge request")
	d.holds(7, 1)
	d.Posted(d.review(comment(address, head, general(3)...)), "nothing was posted: the merge request has another head commit than the reviewed one. For these points, put the points in your Slack answer")
}

func TestWhatIsNotPostedStaysInSlack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-10")
	d := newDesk(t)
	d.gitlab.SetToken(fakegitlab.Token, "read_api")
	d.Posted(d.review(), "you can't comment in GitLab: the access token of this channel's GitLab connection can only read", "put the points in your Slack answer")
	d.gitlab.SetToken(fakegitlab.Token, "api")
	d.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "POST" && done {
			d.turnOff()
		}
		return false
	})
	d.Posted(d.review(comment(address, head, general(3)...)), `"comment":1,"outcome":"posted"`, `"comment":2,"outcome":"not_posted","reason":"GitLab is no longer available in this channel"`, `"comment":3,"outcome":"not_posted"`)
	d.holds(7, 1)
}

func TestAReviewWithoutTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-13")
	d := newDesk(t)
	d.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "POST" && done {
			d.Clock.Advance(run.Standard.Work - run.LastStepNeeds - 14*time.Second)
		}
		return false
	})
	d.Posted(d.review(comment(address, head, general(2)...)), `"comment":1,"outcome":"posted"`, `"comment":2,"outcome":"not_posted","reason":"the run's time is almost over"`)
	d.holds(7, 1)
}

func TestAnEndedReviewNamesItsMergeRequests(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-11")
	d := newDesk(t)
	var urls []string
	for n := 11; n <= 17; n++ {
		d.request(n, nil)
		urls = append(urls, strings.Replace(address, "/7", fmt.Sprint("/", n), 1))
	}
	commented := 0
	d.Model.SetScript(func(req fakemodel.Request) *fakemodel.Reply {
		last := req.Blocks(len(req.Messages) - 1)
		if last[0].Type != "tool_result" {
			return fakemodel.Tool("confirm_review", object{"merge_requests": urls})
		}
		if commented++; commented <= 6 {
			return fakemodel.Tool("comment_on_merge_request", object{"merge_request": urls[commented-1], "head_sha": head, "comments": general(1)})
		}
		return &fakemodel.Reply{Status: 400}
	})
	root := d.Mention(rig.Requester, "", "Review all.")
	d.start(root)
	notice := d.Posted(root, "Comments may already be on").Plain()
	if !house.Has(notice, "group/project!11", "group/project!15", " and 1 more.") || strings.Contains(notice, "!16") || strings.Contains(notice, "!17") {
		t.Errorf("notice: %s", notice)
	}
	d.Model.SetScript(nil)
	d.gitlab.SetToken("another")
	d.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	root = d.Mention(rig.Requester, "", "Something else.")
	d.Idle()
	if text := d.Own(root)[0].Plain(); strings.Contains(text, "Comments may") {
		t.Errorf("a run without a review says: %s", text)
	}
}

func TestWhoCanStartAReview(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-12")
	d := newDesk(t)
	offered := func() bool {
		d.Idle()
		all := d.Model.Requests()
		return all[len(all)-1].HasTool("confirm_review")
	}
	root := d.Mention(rig.Requester, "", "Hello.")
	if !offered() {
		t.Error("a mention cannot start a review")
	}
	d.Say(rig.Requester, root, "And now?")
	rig.Eventually(t, "a second answer", func() bool { return len(d.Own(root)) == 2 })
	if offered() {
		t.Error("a reply can start a review")
	}
	var id string
	d.Must(d.DB.QueryRow(t.Context(), "select id from runs limit 1").Scan(&id))
	may := []string{run.Mention, run.Again}
	for _, kind := range append(may, run.BotMention, run.Reply, run.NewMessage, run.Alert, run.AgainReads, run.AgainOther, run.AgainApp, run.Change, run.Repair, run.Comment, run.FollowUp, run.Schedule, run.Webhook) {
		if tools := d.Tools(run.Run{ID: id, Kind: kind, TeamID: fakeslack.TeamID, ChannelID: rig.Channel}); (len(tools) > 0) != slices.Contains(may, kind) {
			t.Errorf("a request of the kind %s gets %d tools for a review", kind, len(tools))
		}
	}
	d.turnOff()
	d.Mention(rig.Requester, "", "Hello.")
	if offered() {
		t.Error("a review can start without GitLab")
	}
}
