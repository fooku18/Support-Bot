package bot_test

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b *bench) reports() []settings.Report {
	b.T.Helper()
	all, err := b.Settings.Reports(b.T.Context(), 10, 0)
	b.Must(err)
	return all
}

func typed(form fakeslack.State) string {
	text, _ := form["feedback"]["value"].(map[string]any)["value"].(*string)
	if text == nil {
		return ""
	}
	return *text
}

func TestWrittenFeedback(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-24", "CMD-25", "CMD-26", "CMD-27")
	b := newBench(t)
	root := b.Say(rig.Colleague, "", "a private matter")
	source := b.Mention(rig.Requester, root, "!feedback too slow,\n&lt;really&gt; ")
	entry := b.Told(rig.Requester, "Send feedback to the people who run this bot.")
	draft := typed(b.form(rig.Requester, entry))
	view := string(b.Slack.Views()[0].View)
	if draft != "too slow,\n<really> " {
		t.Fatalf("the form holds %q", draft)
	}
	if !strings.Contains(view, "everyone with access to the settings can read it") || strings.Contains(view, "was cut") || strings.Contains(view, "private matter") {
		t.Fatal(view)
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("feedback", " \n") }); !strings.Contains(answer, "Write your feedback first.") {
		t.Fatal(answer)
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("feedback", "too slow") }); answer != "null" {
		t.Fatal(answer)
	}
	if note := b.Told(rig.Requester, "Thanks, your feedback was sent."); note.ThreadTS != root {
		t.Fatalf("thanked in %q", note.ThreadTS)
	}
	b.form(rig.Requester, entry)
	if answer := b.submit(rig.Requester, func(fakeslack.State) {}); !strings.Contains(answer, "already sent") {
		t.Fatal(answer)
	}
	b.Mention(rig.Requester, "", "!feedback")
	rig.Eventually(t, "the second button", func() bool { return len(b.Slack.Ephemerals(rig.Requester)) == 3 })
	if draft := typed(b.form(rig.Requester, b.Slack.Ephemerals(rig.Requester)[2])); draft != "" {
		t.Fatalf("the form holds %q", draft)
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("feedback", "a second one") }); answer != "null" {
		t.Fatal(answer)
	}
	all := b.reports()
	if len(all) != 2 || all[1].Text != "too slow" || all[1].UserID != rig.Requester || all[1].ChannelID != rig.Channel || all[1].ThreadTS != root || all[1].SourceTS != source || all[0].ThreadTS != "" || all[0].Text != "a second one" {
		t.Fatalf("%+v", all)
	}
	rig.Eventually(t, "two thanks", func() bool { return len(b.Slack.Ephemerals(rig.Requester)) == 4 })
	b.own(root, 0)
	b.Must(b.Settings.ResetChannel(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel))
	b.Must(b.Settings.DeleteReport(t.Context(), rig.Actor, all[0].ID))
	if left := b.reports(); len(left) != 1 || left[0].ID != all[1].ID {
		t.Fatalf("%+v", left)
	}
	if n := b.Count("select count(*) from audit where action = 'feedback.delete' and detail::text not like '%second%'"); n != 1 {
		t.Fatal("the deletion is not recorded, or with the text")
	}
	_, err := b.DB.Exec(t.Context(), "delete from workspaces")
	b.Must(err)
	if left := b.reports(); len(left) != 0 {
		t.Fatalf("%+v", left)
	}
}

func TestLongFeedbackIsCutInTheForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-39")
	b := newBench(t)
	b.Mention(rig.Requester, "", "!feedback "+strings.Repeat("🙂", 1500)+"end")
	if got := typed(b.form(rig.Requester, b.Told(rig.Requester, "Send feedback"))); got != strings.Repeat("🙂", 1500) {
		t.Fatalf("the form holds %d characters", len([]rune(got)))
	}
	if view := string(b.Slack.Views()[0].View); !strings.Contains(view, "Your text was cut to 3,000 characters.") {
		t.Fatal(view)
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("feedback", strings.Repeat("a", 3001)) }); !strings.Contains(answer, "at most 3000 characters") {
		t.Fatal(answer)
	}
	b.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
	b.Clock.Advance(2 * time.Minute)
	if answer := b.submit(rig.Requester, func(fakeslack.State) {}); !strings.Contains(answer, `"response_action":"errors"`) || len(b.reports()) != 0 {
		t.Fatalf("somebody who left the channel is answered with %s", answer)
	}
}
