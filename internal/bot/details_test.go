package bot_test

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const oldResult = "# Prices\n**Prices** show [cents](https://example.com/a?b=1&c=2), <!channel>.\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\nfunc a() {}\n```"

func (b *bench) folded(answer string) (root string, old fakeslack.Message) {
	b.T.Helper()
	resume := b.model.Pause()
	root = b.Mention(rig.Requester, "", "STUB_REPLY first")
	for n, text := range []string{answer, "**Newer.**"} {
		source := root
		if n > 0 {
			resume = b.model.Pause()
			source = b.Mention(rig.Requester, root, "STUB_REPLY second")
		}
		b.until(source, "working")
		b.Publishes()
		resume()
		b.until(source, "done")
		if n == 0 {
			old = b.Own(root)[0]
			b.Must(b.store(source, text))
		}
	}
	b.folds()
	old, _ = b.Slack.Message(rig.Channel, old.TS)
	if rig.Labels(old.Buttons()) != "Details" {
		b.T.Fatalf("the old result has the buttons %q", rig.Labels(old.Buttons()))
	}
	return root, old
}

func (b *bench) store(source, answer string) error {
	_, err := b.DB.Exec(context.Background(), "update runs set answer = $2 where source_ts = $1", source, answer)
	return err
}

func (b *bench) folds() {
	b.T.Helper()
	b.Must(b.engine.Fold(context.Background()))
}

func (b *bench) opened(user string, m fakeslack.Message) (texts []string, view fakeslack.View) {
	b.T.Helper()
	before := len(b.Slack.Views())
	b.Press(user, m, "Details")
	rig.Eventually(b.T, "the form", func() bool { return len(b.Slack.Views()) > before })
	view = b.Slack.Views()[before]
	var form struct {
		Submit any
		Blocks []struct {
			Type string
			Text struct{ Type, Text string }
		}
	}
	b.Must(json.Unmarshal(view.View, &form))
	if form.Submit != nil {
		b.T.Errorf("the form has a button to send: %s", view.View)
	}
	for _, one := range form.Blocks {
		if one.Type != "section" || one.Text.Type != "mrkdwn" {
			b.T.Errorf("the form has a part %+v", one)
		}
		texts = append(texts, one.Text.Text)
	}
	return texts, view
}

func TestDetailsShowTheWholeOldText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-10", "FLD-12")
	b := newBench(t)
	_, old := b.folded(oldResult)
	got, _ := b.opened(rig.Colleague, old)
	want := "*Prices*\n*Prices* show <https://example.com/a?b=1&amp;c=2|cents>, "
	if len(got) != 2 || !strings.HasPrefix(got[0], want) || !strings.Contains(got[0], "\n• one\n• two\n\n```\n") || !strings.Contains(got[0], "```\nfunc a() {}\n```") || strings.Contains(got[0], "<!") {
		t.Errorf("the form shows\n%s", strings.Join(got, "\n--\n"))
	}
	if last := got[len(got)-1]; last != "Merge request <https://gitlab.example.com/group/app/-/merge_requests/7|group/app!7>" {
		t.Errorf("the links are %s", last)
	}
	if n := len(b.Slack.Ephemerals(rig.Colleague)); n != 0 {
		t.Errorf("%d private notes", n)
	}
}

func TestDetailsOfAQuestionAndANotice(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-10")
	b := newBench(t)
	_, old := b.folded("x")
	question, _ := json.Marshal(tool.Question{Text: "**Which** one?", Choices: []string{"A", "B"}})
	answer, _ := json.Marshal(tool.Answer{By: rig.Colleague, Text: "B"})
	for _, sql := range []string{
		"insert into questions (run_id, call_id, question, message_ts, answer) select run_id, 'asked', $1, message_ts, $2 from folds",
		"update folds set call_id = 'asked' where $1::text is not null and $2::text is not null",
	} {
		_, err := b.DB.Exec(t.Context(), sql, string(question), string(answer))
		b.Must(err)
	}
	button := old.Buttons()[0]
	button.Value += ":asked"
	before := len(b.Slack.Views())
	b.Slack.Click(rig.Requester, rig.Channel, old.TS, button)
	rig.Eventually(t, "the form", func() bool { return len(b.Slack.Views()) > before })
	form := string(b.Slack.Views()[before].View)
	for _, want := range []string{`*Which* one?\n\n• A\n• B`, "✓ \\u003c@" + rig.Colleague + "\\u003e: B", "group/app!7"} {
		if !strings.Contains(form, want) && !strings.Contains(form, strings.NewReplacer(`\u003c`, "<", `\u003e`, ">").Replace(want)) {
			t.Errorf("the form lacks %s:\n%s", want, form)
		}
	}
}

func TestALongTextIsCutInTheForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-12", "FLD-16")
	b := newBench(t)
	root, old := b.folded("x")
	for name, c := range map[string]struct {
		text string
		cut  bool
	}{
		"code over several parts": {"before\n```go\n" + strings.Repeat("a := 1 // one line\n", 400) + "```\nafter", false},
		"too many parts":          {strings.Repeat(strings.Repeat("word ", 310)+"\n", 120), true},
		"too many bytes":          {strings.Repeat(strings.Repeat("語", 2900)+"\n", 90), true},
	} {
		b.Must(b.store(root, c.text))
		got, view := b.opened(rig.Requester, old)
		if len(got) > 97 || len(view.View) > 250_000 {
			t.Errorf("%s: %d parts, %d bytes", name, len(got), len(view.View))
		}
		if cut := strings.Contains(got[len(got)-2], "The rest of this text is cut"); cut != c.cut {
			t.Errorf("%s: cut %v", name, cut)
		}
		if !strings.Contains(got[len(got)-1], "group/app!7") {
			t.Errorf("%s: the links are missing", name)
		}
		lines := 0
		for _, part := range got {
			if n := utf8.RuneCountInString(part); n > 3000 || strings.Count(part, "```")%2 != 0 {
				t.Errorf("%s: a part with %d characters and %d marks of code", name, n, strings.Count(part, "```"))
			}
			lines += strings.Count(part, "a := 1 // one line\n")
		}
		if strings.Contains(name, "code") && (lines != 400 || len(got) < 3) {
			t.Errorf("%d lines of code in %d parts", lines, len(got))
		}
	}
}

func TestWhoCanOpenTheDetails(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-11")
	b := newBench(t)
	_, old := b.folded("**secret of the thread**")
	other := b.finished("another thread")
	elsewhere := b.Own(other)[0]
	b.Press(rig.Outsider, old, "Details")
	b.handled()
	b.Slack.Click(rig.Colleague, rig.Channel, elsewhere.TS, old.Buttons()[0])
	b.Told(rig.Colleague, "I can’t take this request right now.")
	wrong := old.Buttons()[0]
	wrong.Value = "nothing"
	b.Slack.Click(rig.Requester, rig.Channel, old.TS, wrong)
	b.Told(rig.Requester, "I can’t take this request right now.")
	if n := len(b.Slack.Views()); n != 0 {
		t.Fatalf("%d forms opened", n)
	}
	if got, _ := b.opened(rig.Colleague, old); got[0] != "*secret of the thread*" {
		t.Errorf("a colleague reads %q", got)
	}
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "views.open" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	b.Press(rig.Requester, old, "Details")
	b.Told(rig.Requester, "The details could not be opened.")
}

func TestVotesOnAFoldedAnswerStay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-7", "FBK-1")
	b := newBench(t)
	root := b.finished("42")
	b.Press(rig.Requester, b.Own(root)[0], "Helpful")
	b.Told(rig.Requester, "Thanks, your vote was saved")
	_, err := b.DB.Exec(t.Context(), "insert into folds (run_id, conversation_id, message_ts, line, by_user, created_at, due_at) select id, conversation_id, answer_ts, 'Replaced: 42', user_id, now(), $1 from runs", b.Clock.Now())
	b.Must(err)
	b.folds()
	if got := rig.Labels(b.Own(root)[0].Buttons()); got != "Details" {
		t.Errorf("a folded answer has the buttons %s", got)
	}
	if got := b.votes(); got != rig.Requester+":up:" {
		t.Errorf("the votes are %q", got)
	}
}

func TestWhoeverDecidesReadsTheOldText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-13", "REP-3")
	b := newBench(t)
	root, _ := b.folded("**Prices show cents.** In the whole shop.")
	b.Say(rig.Colleague, root, "and in euros? STUB_REPLY yes")
	thread := b.decisions(1)[0].AllText()
	if !strings.Contains(thread, "In the whole shop.") || strings.Contains(thread, "Replaced: ") {
		t.Errorf("the model that decides reads\n%s", thread)
	}
}
