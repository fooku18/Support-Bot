package e2e

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/patience"
	"lumi/e2e/scenario"
	"lumi/e2e/world"
)

type defaults struct{ scenario.Admin }

func (defaults) DefaultModel() string { return "sonnet" }

func (defaults) ModelID(key string) string { return key }

func TestScenariosOfControls(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	scenarios := scenario.Load(t, "scenarios")
	runner := &scenario.Runner{Slack: w.Slack, Admin: defaults{}, Asked: w.Asked, Settle: 0.2, Wait: patience.For(60 * time.Second)}
	w.Start()
	t.Run("all", func(t *testing.T) {
		for _, name := range []string{"ask-resume", "no-answer", "cancel", "steer", "message-lifecycle", "output-cap", "thread-followup"} {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				channel, user := w.Channel(name)
				runner.Run(t, channel, user, scenarios[name])
			})
		}
	})
}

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
	question := w.Slack.Thread(channel, root)[1]
	w.Slack.Click(user, channel, question.TS, question.Buttons()[1])
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "User answered: production") {
		t.Fatalf("answer: %s", text)
	}
	p.Until("the acknowledgement of everything", func() bool { return w.Slack.Unacknowledged() == 0 })
}
