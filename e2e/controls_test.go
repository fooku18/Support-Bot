package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
)

func TestQuestionSurvivesAKill(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	channel, user := w.Channel("alerts")
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if len(r.Messages) > 1 {
			return fakemodel.Text("READ " + r.AllText())
		}
		return fakemodel.Tool("ask_user", map[string]any{"question": "Which environment?", "options": []map[string]string{{"label": "staging"}, {"label": "production"}}})
	})
	p := w.Start()
	root := w.Say(channel, user, "", "deploy?")
	waiting := func() bool {
		var n int
		if err := w.DB.QueryRow(t.Context(), "select count(*) from runs where state = 'waiting'").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}
	p.Until("the question", waiting)
	p.Kill()
	p = w.Start()
	var question fakeslack.Message
	for _, m := range w.Slack.Thread(channel, root) {
		if m.MetadataType() == "lumi_question" {
			question = m
		}
	}
	w.Slack.Click(user, channel, question.TS, question.Buttons()[1])
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "User answered: production") {
		t.Fatalf("answer: %s", text)
	}
	p.Until("the acknowledgement of everything", func() bool { return w.Slack.Unacknowledged() == 0 })
}
