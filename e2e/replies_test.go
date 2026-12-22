package e2e

import (
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

func TestAWrongModelStopsTheStart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-31", "FBK-16")
	w := world.New(t)
	for name, wrong := range map[string]string{"THREAD_REPLY_MODEL": "tiny", "REANSWER_LADDER": `{"claude":["sonnet","tiny"]}`} {
		w.Env[name] = wrong
		if log := w.Launch().Ended(); !strings.Contains(log, name) || !strings.Contains(log, "tiny") || strings.Contains(log, `"msg":"listening"`) {
			t.Errorf("%s=%s: the process ends with\n%s", name, wrong, log)
		}
		delete(w.Env, name)
	}
}

func TestAReplyWithoutAMentionAndAnotherTry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-31", "FBK-7")
	w := world.New(t)
	w.Env["THREAD_REPLY_MODEL"], w.Env["REANSWER_LADDER"] = "opus", `{"claude":["sonnet","opus"]}`
	channel, user := w.Channel("orders")
	w.Model.Judge(func(r fakemodel.Request) *fakemodel.Reply {
		return fakemodel.Verdict(strings.Contains(r.AllText(), "and in May?"))
	})
	p := w.Start()
	root := w.Say(channel, user, "", "How many orders? STUB_REPLY 42")
	w.Await(channel, root, 1)
	w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: root, Text: "and in May? STUB_REPLY 17"})
	answer := w.Await(channel, root, 2)[1]
	if decisions := w.Model.Decisions(); len(decisions) != 1 || decisions[0].Model != "claude-opus-5-5" {
		t.Fatalf("%d decisions, not one of the configured model", len(decisions))
	}
	click := func(ts string, buttons []fakeslack.Button, label string) {
		i := slices.IndexFunc(buttons, func(b fakeslack.Button) bool { return b.Text == label })
		if i < 0 {
			t.Fatalf("no button %q", label)
		}
		w.Slack.Click(user, channel, ts, buttons[i])
	}
	click(answer.TS, answer.Buttons(), "Not helpful")
	p.Until("the form", func() bool { return len(w.Slack.Views()) == 1 })
	view := w.Slack.Views()[0]
	if got := string(w.Slack.Submit(user, view.View, view.State().Pick("reason", "wrong"))(10 * time.Second)); got != "" {
		t.Fatalf("the form answers %s", got)
	}
	p.Until("the offer", func() bool { return len(w.Slack.Ephemerals(user)) == 1 })
	offer := w.Slack.Ephemerals(user)[0]
	click(offer.TS, offer.Buttons(), "Upgrade to Claude Opus 5.5")
	if again := w.Await(channel, root, 3)[2].Plain(); !strings.Contains(again, "17") || !strings.Contains(again, "Claude Opus 5.5") {
		t.Fatalf("the answer after the button is %s", again)
	}
}
