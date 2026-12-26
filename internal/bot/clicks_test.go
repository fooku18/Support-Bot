package bot_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func TestClickCountsOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-24")
	b := newBench(t)
	b.stop()
	var clicked atomic.Int32
	b.add = func(intake *bot.Bot) {
		intake.OnClick("approve", func(context.Context, pgx.Tx, bot.Click) (bot.Then, error) {
			clicked.Add(1)
			return bot.Then{Tell: "counted"}, nil
		})
	}
	b.start(run.Standard)
	answer := b.Posted(b.Mention(rig.Requester, "", "STUB_REPLY fine"), "fine")
	b.Clock.Advance(2 * time.Minute)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	b.Slack.Click(rig.Requester, rig.Channel, answer.TS, fakeslack.Button{ActionID: "approve:1", Value: "x"})
	rig.Eventually(t, "the acknowledgement of a click that cannot be handled yet", func() bool { return b.Slack.Unacknowledged() == 0 })
	b.stop()
	if clicked.Load() != 0 {
		t.Fatal("the click was handled before Slack said who may use the bot")
	}
	b.Slack.SetFault(nil)
	b.start(run.Standard)
	b.Told(rig.Requester, "counted")
	b.stop()
	b.start(run.Standard)
	b.never("the click counted twice", func() bool { return clicked.Load() != 1 })
}

func TestFormAnswersWhileSlackWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-25")
	b := newBench(t)
	b.stop()
	b.add = func(intake *bot.Bot) { intake.OnForm("note", bot.Form{Field: "text", Do: note}) }
	b.start(run.Standard)
	view, _ := json.Marshal(map[string]string{"callback_id": "note", "private_metadata": `{"channel":"` + rig.Channel + `"}`})
	submit := func(text string) string {
		answer := b.Slack.Submit(rig.Requester, view, map[string]map[string]any{
			"text":  {"input": map[string]string{"type": "plain_text_input", "value": text}},
			"scope": {"input": map[string]any{"type": "static_select", "selected_option": map[string]string{"value": "channel"}}},
		})
		return string(answer(3 * time.Second))
	}
	if got := submit(""); !strings.Contains(got, "Write something.") {
		t.Fatalf("the form shows: %s", got)
	}
	if got := submit("fine"); got != "null" {
		t.Fatalf("a taken form is answered with %q", got)
	}
	for _, text := range []string{"broken", "slow"} {
		if got := submit(text); got != "" {
			t.Fatalf("%s: a form that was not taken is acknowledged with %s", text, got)
		}
	}
}

func note(ctx context.Context, s bot.Submission) (*bot.Reply, error) {
	text := s.Values["text"]["input"].Value
	switch text {
	case "":
		return nil, bot.Mistake{Field: "text", Text: "Write something."}
	case "broken":
		return nil, errors.New("the database is away")
	case "slow":
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if s.User != rig.Requester || s.Channel != rig.Channel || s.Values["scope"]["input"].Selected.Value != "channel" {
		return nil, errors.New("wrong submission")
	}
	return nil, nil
}

func TestMessagesAndClicksWaitForTheDatabase(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-32")
	b := newBench(t)
	b.model.SetScript(ask("staging", "production"))
	root := b.Mention(rig.Requester, "", "deploy?")
	question := b.Posted(root, "Which environment?")
	b.until(root, "waiting")
	rename := func(from, to string) {
		_, err := b.DB.Exec(t.Context(), "alter table "+from+" rename to "+to)
		b.Must(err)
	}
	rename("slack_events", "elsewhere")
	b.Press(rig.Requester, question, "staging")
	b.Mention(rig.Colleague, root, "status")
	time.Sleep(500 * time.Millisecond)
	rename("elsewhere", "slack_events")
	b.until(root, "done")
	b.Told(rig.Colleague, "in this thread")
}
