package bot_test

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b *bench) choose(edit func(*settings.Choices)) {
	b.T.Helper()
	b.Must(rig.Choose(context.Background(), b.Settings, rig.Channel, edit))
}

func (b *bench) defaults(edit func(*settings.Defaults)) {
	b.T.Helper()
	_, err := b.Settings.SaveDefaults(context.Background(), rig.Actor, fakeslack.TeamID, edit)
	b.Must(err)
}

func (b *bench) choices() settings.Choices {
	b.T.Helper()
	c, err := b.Settings.Choices(context.Background(), fakeslack.TeamID, rig.Channel)
	b.Must(err)
	return c
}

func (b *bench) configure(user, thread string) (string, fakeslack.Ephemeral) {
	b.T.Helper()
	before := len(b.Slack.Ephemerals(user))
	ts := b.mention(user, thread, "!config")
	rig.Eventually(b.T, "the answer to !config", func() bool { return len(b.Slack.Ephemerals(user)) > before })
	if thread != "" {
		ts = thread
	}
	return ts, b.Slack.Ephemerals(user)[before]
}

func TestConfigSaysWhatHoldsHere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-12", "CMD-18", "CTL-43")
	b := newBench(t)
	b.stop()
	b.add = func(intake *bot.Bot) {
		intake.OnConfig(func(_ context.Context, c settings.Channel) (bot.Part, error) {
			if c.Instructions == "" {
				return bot.Part{}, nil
			}
			return bot.Part{Line: "2 schedules run here.", Warning: "The budget is used up.", Tools: []bot.Tool{{Name: "Docs <b>"}}}, nil
		})
	}
	b.start(run.Standard)
	root, entry := b.configure(rig.Requester, "")
	want := "In #alerts I answer mentions and follow-ups. I use no tools and Sonnet."
	if entry.Text != want || entry.ThreadTS != "" || !strings.Contains(entry.Plain(), want+"\n") {
		t.Fatalf("%s", entry.Plain())
	}
	if buttons := entry.Buttons(); len(buttons) != 2 || buttons[0].Text != "Edit settings" || buttons[1].Text != "Open full settings" ||
		!strings.Contains(string(entry.Blocks), `"url":"https://lumi.example.com/workspaces/`+fakeslack.TeamID+`/channels/`+rig.Channel+`/settings"`) {
		t.Fatalf("%s", entry.Blocks)
	}
	b.assign("slack")
	b.defaults(func(d *settings.Defaults) { d.Instructions, d.CodingModel = "be kind", "opus" })
	b.choose(func(c *settings.Choices) { c.Model, c.Effort, c.AutoReplies = "opus", "high", false })
	_, entry = b.configure(rig.Requester, root)
	if want := "In #alerts I answer mentions. I use 1 tool and Opus at high effort, and follow the workspace instructions."; entry.Text != want || entry.ThreadTS != root {
		t.Fatalf("%s", entry.Text)
	}
	b.assign("gitlab")
	b.choose(func(c *settings.Choices) {
		c.Model, c.NewThreads, c.AutoReplies, c.Instructions = "", true, true, "be brief"
	})
	_, err := b.DB.Exec(t.Context(), "update connections set problem = 'refused' where kind = 'gitlab'")
	b.Must(err)
	_, entry = b.configure(rig.Requester, root)
	if want := "In #alerts I answer mentions, follow-ups and new top-level messages. I use 3 tools and Sonnet at high effort, with Opus for code changes, and follow this channel's own instructions.\n2 schedules run here.\n⚠ The budget is used up.\n⚠ 2 tools are not working: GitLab, Docs &lt;b&gt;"; entry.Text != want {
		t.Fatalf("%s", entry.Text)
	}
	b.own(root, 0)
}

func TestTheFormShowsWhatHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-13", "CMD-14", "CMD-40")
	b := newBench(t)
	_, entry := b.configure(rig.Requester, "")
	form := b.form(rig.Requester, entry)
	view := string(b.Slack.Views()[0].View)
	for _, want := range []string{"Applies to later requests in #alerts.", "Workspace default (Sonnet)", "Workspace default (provider default)", "Follow-ups in a thread where I was mentioned", "New top-level messages in the channel"} {
		if !strings.Contains(view, want) {
			t.Fatalf("lacks %q: %s", want, view)
		}
	}
	if _, ok := form["coding"]; ok {
		t.Fatal("a channel without GitLab has a model for code changes")
	}
	long := strings.Repeat("ä", 2999) + "🙂 " + strings.Repeat("b", 900)
	b.assign("gitlab")
	b.defaults(func(d *settings.Defaults) { d.Model, d.Effort, d.PlanningModel = "opus", "low", "opus" })
	b.choose(func(c *settings.Choices) { c.Instructions, c.NewThreads, c.AutoReplies = long, true, false })
	form = b.form(rig.Requester, entry)
	view = string(b.Slack.Views()[1].View)
	for _, want := range []string{"Workspace default (Opus)", "Workspace default (low)", "Default (Opus)", "Coding model"} {
		if !strings.Contains(view, want) {
			t.Fatalf("lacks %q: %s", want, view)
		}
	}
	form.Pick("coding", "sonnet")
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s["coding"] = form["coding"] }); answer != "null" {
		t.Fatal(answer)
	}
	want := settings.Choices{NewThreads: true, Defaults: settings.Defaults{Instructions: long, PlanningModel: "sonnet", CodingModel: "sonnet"}}
	if got := b.choices(); got != want {
		t.Fatalf("%+v", got)
	}
	b.choose(func(c *settings.Choices) { c.PlanningModel, c.CodingModel = "opus", "sonnet" })
	form = b.form(rig.Requester, entry)
	if _, ok := form["coding"]; ok || !strings.Contains(string(b.Slack.Views()[2].View), "Coding model: Opus plans and Sonnet carries out code changes.") {
		t.Fatal("two models are shown as one")
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Pick("effort", "max") }); answer != "null" {
		t.Fatal(answer)
	}
	if got := b.choices(); got.PlanningModel != "opus" || got.CodingModel != "sonnet" || got.Effort != "max" || got.Instructions != long {
		t.Fatalf("%+v", got)
	}
}

func TestASavedFormSaysWhatChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-15", "CMD-16", "CMD-9")
	b := newBench(t)
	b.assign("gitlab")
	root, entry := b.configure(rig.Requester, "")
	b.form(rig.Requester, entry)
	b.form(rig.Requester, entry)
	if answer := b.submit(rig.Requester, func(fakeslack.State) {}); answer != "null" {
		t.Fatal(answer)
	}
	b.own(root, 0)
	secret := "ask <!here> " + strings.Repeat("x", 1500)
	change := func(s fakeslack.State) {
		s.Check("replies").Pick("model", "opus").Pick("coding", "sonnet").Pick("effort", "high").Type("part1", secret)
	}
	for range 2 {
		if answer := b.submit(rig.Requester, change); answer != "null" {
			t.Fatal(answer)
		}
	}
	post := b.own(root, 1)[0]
	if want := "<@" + rig.Requester + "> changed this channel's settings.\nWhen I answer: mentions\nModel: default → Opus\nCoding model: default → Sonnet\nEffort: default → high\nInstructions: set (1,512 characters)"; post.Text != want {
		t.Fatalf("%s", post.Text)
	}
	if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("part1", "older") }); !strings.Contains(answer, "changed in the meantime") {
		t.Fatalf("a form on older settings is answered with %s", answer)
	}
	for _, step := range []struct{ text, want string }{{"new", "Instructions: edited (3 characters)"}, {"", "Instructions: removed"}} {
		b.form(rig.Requester, entry)
		if answer := b.submit(rig.Requester, func(s fakeslack.State) { s.Type("part1", step.text) }); answer != "null" {
			t.Fatal(answer)
		}
		b.posted(root, "changed this channel's settings.\n"+step.want)
	}
	b.own(root, 3)
	if n := b.count("select count(*) from audit where action = 'channel.settings' and actor = $1", "slack:"+fakeslack.TeamID+"/"+rig.Requester); n != 3 {
		t.Fatalf("%d changes recorded", n)
	}
}

func TestTheFormSaysWhatIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-17")
	b := newBench(t)
	root, entry := b.configure(rig.Requester, "")
	b.form(rig.Requester, entry)
	for text, want := range map[string]string{strings.Repeat("a", 3000): "at most 4000 are possible", "bell \x07": "control character"} {
		answer := b.submit(rig.Requester, func(s fakeslack.State) {
			s.Type("part1", text).Type("part2", strings.Repeat("b", 1001*(len(text)/3000)))
		})
		if !strings.Contains(answer, `"errors":{"part1":"`) || !strings.Contains(answer, want) {
			t.Fatalf("answered with %s", answer)
		}
	}
	b.own(root, 0)
}

func TestAFormThatDoesNotOpen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-36")
	b := newBench(t)
	_, entry := b.configure(rig.Requester, "")
	var fault *fakeslack.Fault
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "views.open" {
			return fault
		}
		return nil
	})
	for _, step := range []struct {
		fault fakeslack.Fault
		want  string
	}{
		{fakeslack.Fault{Error: "expired_trigger_id"}, "try the button again"},
		{fakeslack.Fault{Status: 503}, "try the button again"},
		{fakeslack.Fault{Error: "invalid_arguments"}, "Slack refused the form. Nothing was changed"},
	} {
		fault = &step.fault
		before := len(b.Slack.Ephemerals(rig.Requester))
		b.use(rig.Requester, entry)
		rig.Eventually(t, "a note", func() bool { return len(b.Slack.Ephemerals(rig.Requester)) == before+1 })
		if note := b.Slack.Ephemerals(rig.Requester)[before]; !strings.Contains(note.Text, step.want) {
			t.Fatalf("%+v: %s", step.fault, note.Text)
		}
	}
	fault = nil
	b.Clock.Advance(time.Hour)
	b.form(rig.Requester, entry)
}
