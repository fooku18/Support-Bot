package e2e

import (
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/settings"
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

func again(w *world.World, p *world.Process, channel, user string, answer fakeslack.Message, label string) {
	w.T.Helper()
	click := func(ts string, buttons []fakeslack.Button, label string) {
		w.T.Helper()
		i := slices.IndexFunc(buttons, func(b fakeslack.Button) bool { return b.Text == label })
		if i < 0 {
			w.T.Fatalf("no button %q", label)
		}
		w.Slack.Click(user, channel, ts, buttons[i])
	}
	p.Until("the end of the run", func() bool {
		var open int
		return w.DB.QueryRow(w.T.Context(), "select count(*) from runs where state <> 'done'").Scan(&open) == nil && open == 0
	})
	forms, notes := len(w.Slack.Views()), len(w.Slack.Ephemerals(user))
	click(answer.TS, answer.Buttons(), "Not helpful")
	p.Until("the form", func() bool { return len(w.Slack.Views()) > forms })
	view := w.Slack.Views()[forms]
	if got := string(w.Slack.Submit(user, view.View, view.State().Pick("reason", "wrong"))(10 * time.Second)); got != "" {
		w.T.Fatalf("the form answers %s", got)
	}
	p.Until("the offer", func() bool { return len(w.Slack.Ephemerals(user)) > notes })
	offer := w.Slack.Ephemerals(user)[notes]
	click(offer.TS, offer.Buttons(), label)
}

func TestInWhoseNameARunActs(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-33", "FBK-11", "FBK-20", "CTL-41", "SLT-8")
	const (
		colleague, app              = "U0E2EP0900", "B0E2EALERT"
		link, search                = "slack_read_message", "slack_search_messages"
		later, schedules, crossPost = "schedule_followup", "channel_schedules", "slack_cross_post"
	)
	w := world.New(t)
	channel, user := w.Channel("alerts")
	w.Slack.AddUser(fakeslack.User{ID: colleague, Name: "a colleague"})
	w.Slack.SetMembers(channel, fakeslack.BotUser, user, colleague)
	if _, err := w.Settings.SaveTrustedBots(t.Context(), rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: app, Channels: []string{channel}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Settings.SetCrossPost(t.Context(), rig.Actor, fakeslack.TeamID, true); err != nil {
		t.Fatal(err)
	}
	has := func(what string, want ...string) {
		t.Helper()
		all := w.Model.Requests()
		last := all[len(all)-1]
		for _, name := range []string{link, search, later, schedules, crossPost} {
			if got := last.HasTool(name) || strings.Contains(last.SystemText(), "- `"+name+"`:"); got != slices.Contains(want, name) {
				t.Errorf("%s: %s is offered: %v", what, name, got)
			}
		}
	}
	p := w.Start()
	root := w.Say(channel, user, "", "STUB_REPLY one")
	first := w.Await(channel, root, 1)[0]
	has("a mention", link, search, later, schedules, crossPost)
	again(w, p, channel, colleague, first, "Try again")
	second := w.Await(channel, root, 2)[1]
	has("the press of a colleague")
	again(w, p, channel, user, second, "Try again")
	w.Await(channel, root, 3)
	has("the press of the requester", link, search, later, schedules, crossPost)
	w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: root, Text: "and now? STUB_REPLY two"})
	reply := w.Await(channel, root, 4)[3]
	has("a reply", link, search, later, schedules)
	again(w, p, channel, user, reply, "Try again")
	w.Await(channel, root, 5)
	has("the press of the requester after a reply", link, search, later, schedules)
	alert := w.Slack.Send(fakeslack.Draft{BotID: app, BotName: "Alerts", Channel: channel, Text: "<@" + fakeslack.BotUser + "> STUB_REPLY three"})
	w.Await(channel, alert, 1)
	has("an app", link, search)
	for _, c := range []struct {
		by   string
		want []string
	}{{user, []string{link, search, later, schedules, crossPost}}, {colleague, []string{schedules, crossPost}}} {
		asked := w.Say(channel, user, "", "STUB_ASK Which one?")
		p.Until("the question", func() bool {
			var waits bool
			return w.DB.QueryRow(t.Context(), "select state = 'waiting' from runs where source_ts = $1", asked).Scan(&waits) == nil && waits
		})
		w.Say(channel, c.by, asked, "continue the second one")
		if got := w.Await(channel, asked, 1)[0].Plain(); !strings.Contains(got, "the second one") {
			t.Fatalf("the answer after the question is %s", got)
		}
		has("an answer by "+c.by, c.want...)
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
	again(w, p, channel, user, answer, "Upgrade to Claude Opus 5.5")
	if again := w.Await(channel, root, 3)[2].Plain(); !strings.Contains(again, "17") || !strings.Contains(again, "Claude Opus 5.5") {
		t.Fatalf("the answer after the button is %s", again)
	}
}
