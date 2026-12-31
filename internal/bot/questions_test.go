package bot_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func ask(options ...string) fakemodel.Script {
	return func(r fakemodel.Request) *fakemodel.Reply {
		for i := len(r.Messages) - 1; r.Messages[i].Role == "user" && i > 0; i-- {
			for _, b := range r.Blocks(i) {
				if b.Type == "tool_result" {
					var text string
					json.Unmarshal(b.Content, &text)
					return fakemodel.Text("RESULT " + text)
				}
			}
		}
		input := map[string]any{"question": "Which environment?"}
		var list []map[string]string
		for _, o := range options {
			list = append(list, map[string]string{"label": o})
		}
		if list != nil {
			input["options"] = list
		}
		return fakemodel.Tool("ask_user", input)
	}
}

func TestQuestionWithButtons(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-9", "CTL-11", "CTL-12", "CTL-13", "CTL-33")
	b := newBench(t)
	b.model.SetScript(ask("staging", "production"))
	root := b.Mention(rig.Requester, "", "deploy?")
	question := b.Posted(root, "Which environment?")
	b.until(root, "waiting")
	if got := fmt.Sprint(question.Buttons()); !strings.Contains(got, "staging") || !strings.Contains(got, "production") {
		t.Fatalf("buttons: %s", got)
	}
	b.Press(rig.Colleague, question, "production")
	b.Told(rig.Colleague, "Only the person who asked can answer this question.")
	b.Say(rig.Colleague, root, "production")
	b.never("somebody else answered", func() bool { return b.state(root) != "waiting" })
	b.Press(rig.Requester, question, "staging")
	answer := b.Posted(root, "RESULT", "User answered: staging", "Current time: ")
	if n := len(b.model.Requests()); n != 2 || answer.TS == question.TS {
		t.Fatalf("%d model requests", n)
	}
	shown, _ := b.Slack.Message(rig.Channel, question.TS)
	if len(shown.Buttons()) != 0 || !strings.Contains(shown.Plain(), "✓ staging") {
		t.Fatalf("the question after its answer: %s", shown.Blocks)
	}
	b.Press(rig.Requester, question, "production")
	b.Told(rig.Requester, "These buttons no longer work.")
	b.never("a second answer continued the run", func() bool { return len(b.model.Requests()) != 2 })
}

func TestQuestionAsText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-9", "CTL-31")
	for name, c := range map[string]struct {
		input map[string]any
		want  string
	}{
		"several at once": {map[string]any{"question": "Which?", "selectionMode": "multi_select", "options": []map[string]string{{"label": "one"}, {"label": "two"}}}, "- one\n- two"},
		"long option":     {map[string]any{"question": "Which?", "options": []map[string]string{{"label": strings.Repeat("x", 76)}}}, "- " + strings.Repeat("x", 76)},
		"no options":      {map[string]any{"question": "Which?"}, "Which?"},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Tool("ask_user", c.input) })
			question := b.Posted(b.Mention(rig.Requester, "", "go"), c.want)
			if n := len(question.Buttons()); n != 0 {
				t.Fatalf("%d buttons", n)
			}
		})
	}
	t.Run("too long", func(t *testing.T) {
		b := newBench(t)
		b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) == 1 {
				return fakemodel.Tool("ask_user", map[string]string{"question": strings.Repeat("x", 3001)})
			}
			return ask()(r)
		})
		b.Posted(b.Mention(rig.Requester, "", "go"), "RESULT", "between 1 and 3000 characters")
	})
	t.Run("too long with its options", func(t *testing.T) {
		b := newBench(t)
		b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) > 1 {
				return ask()(r)
			}
			var options []map[string]string
			for range 13 {
				options = append(options, map[string]string{"label": strings.Repeat("x", 1000)})
			}
			return fakemodel.Tool("ask_user", map[string]any{"question": "Which?", "options": options})
		})
		b.Posted(b.Mention(rig.Requester, "", "go"), "RESULT", "more than 12000 characters together")
	})
}

func TestQuestionWaitsAcrossARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-10", "CTL-11")
	b := newBench(t)
	b.stop()
	limits := run.Standard
	limits.Parallel = 1
	b.start(limits)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	b.model.SetScript(nil)
	other := b.Mention(rig.Colleague, "", "STUB_REPLY meanwhile")
	b.Posted(other, "meanwhile")
	b.stop()
	b.Clock.Advance(72 * time.Hour)
	b.model.SetScript(ask())
	b.start(limits)
	b.Mention(rig.Colleague, root, "continue staging")
	b.Posted(root, "RESULT", "<@"+rig.Colleague+"> answered: staging")
	if n := len(b.Own(root)); n != 2 {
		t.Fatalf("%d posts, want the question once and the answer", n)
	}
}

func TestQuestionOutlivesWhatChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-42", "CMD-21")
	b := newBench(t, lookup())
	b.command(rig.Colleague, "", "!memory remember the first note")
	b.model.SetScript(ask("staging", "production"))
	root := b.Mention(rig.Requester, "", "deploy?")
	question := b.Posted(root, "Which environment?")
	b.until(root, "waiting")
	b.command(rig.Colleague, "", "!memory replace #1 the second note")
	b.Must(rig.Choose(context.Background(), b.Settings, rig.Channel, func(c *settings.Choices) { c.Model, c.Instructions = "opus", "Be brief." }))
	b.stop()
	b.tools = nil
	_, err := b.DB.Exec(context.Background(), "update runs set model = 'a model of the version before'")
	b.Must(err)
	b.start(run.Standard)
	b.Press(rig.Requester, question, "staging")
	b.Posted(root, "RESULT", "User answered: staging")
	next := b.requests(2)[1]
	if system := next.SystemText(); !strings.Contains(system, "the second note") || strings.Contains(system, "the first note") || !strings.Contains(system, "Be brief.") {
		t.Errorf("the run goes on with the instructions\n%s", system)
	}
	if next.HasTool("lookup") {
		t.Error("the run goes on with a tool that is gone")
	}
}

func TestQuestionIsPostedOnceAfterACrash(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-10")
	b := newBench(t)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	b.stop()
	for _, change := range []string{"update runs set state = 'asking'", "update questions set message_ts = ''", "update effects set state = 'started', ended_at = null where key like 'question:%'"} {
		_, err := b.DB.Exec(context.Background(), change)
		b.Must(err)
	}
	b.start(run.Standard)
	b.until(root, "waiting")
	if n := len(b.Own(root)); n != 1 {
		t.Fatalf("the question was posted %d times", n)
	}
	b.Say(rig.Requester, root, "staging")
	b.Posted(root, "User answered: staging")
}

func TestTypedAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-11")
	for _, words := range []string{"teal &amp; blue", "continue teal &amp; blue"} {
		b := newBench(t)
		b.model.SetScript(ask())
		root := b.Mention(rig.Requester, "", "go")
		b.until(root, "waiting")
		b.Say(rig.Requester, root, words)
		b.Slack.Redeliver()
		b.Posted(root, "RESULT", "User answered: teal & blue")
		b.never("the answer counted twice", func() bool { return len(b.model.Requests()) != 2 })
	}
}

func TestNewRequestEndsTheQuestion(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-14")
	for name, request := range map[string]fakeslack.Draft{
		"mention of a colleague": {User: rig.Colleague, Text: "<@" + fakeslack.BotUser + "> something else"},
		"mention with a file":    {User: rig.Requester, Text: "<@" + fakeslack.BotUser + "> here is the log", Files: []fakeslack.File{{Name: "log.txt", MIME: "text/plain", Data: []byte("x")}}},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.model.SetScript(ask("staging"))
			root := b.Mention(rig.Requester, "", "deploy?")
			question := b.Posted(root, "Which environment?")
			b.until(root, "waiting")
			request.Channel, request.Thread = rig.Channel, root
			sent := b.Slack.Send(request)
			b.Posted(root, "RESULT", "Nobody answered this question. A new request in the thread took its place.")
			if m, _ := b.Slack.Message(rig.Channel, sent); len(m.Reactions["eyes"]) != 0 {
				t.Error("👀 on a mention that does not wait")
			}
			b.Press(rig.Requester, question, "staging")
			b.Told(rig.Requester, "These buttons no longer work.")
			last := b.model.Requests()[1]
			if text := last.AllText(); !strings.Contains(text, strings.TrimPrefix(request.Text, "<@"+fakeslack.BotUser+"> ")) {
				t.Fatalf("the new request is missing: %s", text)
			}
		})
	}
}

func TestOtherRunsWaitForTheAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-13", "CTL-14")
	b := newBench(t)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	later := b.Ask(rig.Colleague, root, "later")
	b.Must(b.DB.Tx(context.Background(), func(tx pgx.Tx) error {
		_, _, err := run.Accept(context.Background(), tx, run.Start{Subject: later, EventKey: "later", Kind: "unknown", Text: "STUB_REPLY later"})
		return err
	}))
	b.Say(rig.Colleague, root, "what is this about?")
	b.handled()
	b.stop()
	b.start(run.Standard)
	b.never("the question ended without an answer of its requester", func() bool { return b.state(root) != "waiting" || len(b.model.Requests()) != 1 })
	b.Say(rig.Requester, root, "staging")
	b.Posted(root, "User answered: staging")
	b.model.SetScript(nil)
	b.until(later.Source, "done")
	if n := len(b.Own(root)); n != 3 {
		t.Fatalf("%d posts, want the question and two answers", n)
	}
}

func TestNoQuestionWhileSomebodyWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-15")
	b := newBench(t)
	b.model.SetScript(ask())
	resume := b.model.Pause()
	root := b.Mention(rig.Requester, "", "deploy?")
	b.requests(1)
	b.Mention(rig.Colleague, root, "me too")
	b.handled()
	resume()
	b.Posted(root, "RESULT", "The question was not asked: another request waits in this thread")
	b.Posted(root, "Which environment?")
}

func TestAnswerWithoutAccessContinuesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-28")
	for name, revoke := range map[string]func(b *bench){
		"requester left": func(b *bench) { b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) },
		"channel off": func(b *bench) {
			_, err := b.DB.Exec(context.Background(), "update channels set enabled = false")
			b.Must(err)
		},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t)
			b.model.SetScript(ask())
			root := b.Mention(rig.Requester, "", "deploy?")
			b.until(root, "waiting")
			revoke(b)
			b.Clock.Advance(2 * time.Minute)
			b.Say(rig.Requester, root, "staging")
			b.until(root, "done")
			if n, m := len(b.Own(root)), len(b.model.Requests()); n != 1 || m != 1 {
				t.Fatalf("%d posts and %d model requests after access was lost", n, m)
			}
		})
	}
}

func TestFileIsNoAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-34")
	b := newBench(t)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "deploy?")
	b.until(root, "waiting")
	b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "here is the log", Files: []fakeslack.File{{Name: "log.txt", MIME: "text/plain", Data: []byte("x")}}})
	b.Told(rig.Requester, "A question is waiting in this thread. Answer it or reply `stop`.")
	b.never("a file ended the question", func() bool { return b.state(root) != "waiting" || len(b.model.Requests()) != 1 })
	if len(b.model.Decisions()) != 0 {
		t.Error("a model decided about a file that cannot count while the question waits")
	}
	b.Say(rig.Requester, root, "staging")
	b.Posted(root, "User answered: staging")
}

func TestAnswerThroughAnAppArrivesOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-11")
	for _, words := range []string{"teal", "continue teal"} {
		b := newBench(t)
		b.model.SetScript(ask())
		root := b.Mention(rig.Requester, "", "go")
		b.until(root, "waiting")
		b.throughApp(root, words, "")
		b.Posted(root, "User answered: teal\nCurrent time: ")
	}
}

func TestBareWordOfAColleagueIsNoAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-11")
	b := newBench(t)
	b.model.SetScript(ask())
	root := b.Mention(rig.Requester, "", "shall I go on?")
	b.until(root, "waiting")
	b.Mention(rig.Colleague, root, "continue")
	b.Told(rig.Colleague, "A question is waiting in this thread.")
	b.never("a colleague answered without an answer", func() bool { return b.state(root) != "waiting" })
	b.Say(rig.Requester, root, "continue")
	b.Posted(root, "User answered: continue")
}
