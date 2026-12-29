package e2e

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestAReviewSurvivesTheServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-3", "REV-8")
	w := world.New(t)
	gitlab := fakegitlab.New()
	gitlab.SetToken(fakegitlab.Token, "api")
	const head = "8888888888888888888888888888888888888888"
	const url = "https://" + fakegitlab.Host + "/group/project/-/merge_requests/7"
	project := gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"path_with_namespace": "group/project"}, Under: map[string][]fakegitlab.Object{}})
	project.MergeRequests = []fakegitlab.Object{fakegitlab.MergeRequest(fakegitlab.Object{"iid": 7, "sha": head, "diff_refs": fakegitlab.Object{"base_sha": head, "start_sha": head, "head_sha": head}})}
	w.Proxy.Handle(fakegitlab.Host, gitlab.Handler())
	if _, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegitlab.Token}); err != nil {
		t.Fatal(err)
	}
	channel, user := w.Channel("alerts")
	p := w.Start()
	died := make(chan struct{}, 1)
	gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method != "POST" || !done || len(gitlab.Discussion(project, 7, "")) != 1 {
			return false
		}
		p.Kill()
		died <- struct{}{}
		return true
	})
	written := func(v any) string {
		raw, _ := json.Marshal(v)
		return string(raw)
	}
	root := w.Say(channel, user, "", "STUB_TOOL confirm_review "+written(map[string]any{"merge_requests": []string{url}})+
		"\nSTUB_TOOL comment_on_merge_request "+written(map[string]any{"merge_request": url, "head_sha": head, "comments": []map[string]any{{"body": "First."}, {"body": "Second."}}}))
	var card fakeslack.Message
	p.Until("the card", func() bool {
		for _, m := range w.Slack.Thread(channel, root) {
			if m.FromApp() && len(m.Buttons()) == 1 && m.Buttons()[0].Text == "Start review" {
				card = m
			}
		}
		return card.TS != ""
	})
	w.Slack.Click(user, channel, card.TS, card.Buttons()[0])
	select {
	case <-died:
	case <-time.After(patience.For(time.Minute)):
		t.Fatal("no comment was sent")
	}
	w.Start()
	answer := w.Await(channel, root, 1)[0].Plain()
	if !strings.Contains(answer, `"comment":1,"outcome":"posted"`) || !strings.Contains(answer, `"comment":2,"outcome":"posted"`) {
		t.Errorf("the answer is %s", answer)
	}
	notes := gitlab.Discussion(project, 7, "")
	if len(notes) != 2 || notes[0]["body"] != "First." || notes[1]["body"] != "Second." {
		t.Errorf("the merge request has %v", notes)
	}
}
