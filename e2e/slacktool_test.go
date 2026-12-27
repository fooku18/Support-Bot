package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestWhichRunsReadSlack(t *testing.T) {
	spec.Covers(t, "SLT-8", "SLT-9", "SLT-12", "SLT-22")
	t.Parallel()
	w := world.New(t)
	w.Env["ADMIN_PUBLIC_URL"] = "https://lumi.example.com"
	channel, user := w.Channel("alerts")
	tools := func(what string, r fakemodel.Request, want map[string]bool) {
		t.Helper()
		for name, has := range want {
			if strings.Contains(r.SystemText(), "- `"+name+"`:") != has {
				t.Errorf("%s: %s is offered: %v", what, name, !has)
			}
		}
	}
	last := func() fakemodel.Request {
		all := w.Model.Requests()
		return all[len(all)-1]
	}
	const link, threads, search, user_ = "slack_read_message", "slack_channel_threads", "slack_search_messages", "slack_get_user"
	p := w.Start()
	root := w.Say(channel, user, "", "hello")
	w.Await(channel, root, 1)
	tools("a mention", last(), map[string]bool{link: true, threads: true, search: true, user_: true})
	reply := func() { w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: root, Text: "and now?"}) }
	reply()
	w.Await(channel, root, 2)
	tools("a reply after the mention", last(), map[string]bool{link: true, threads: true, search: true})
	place, author := w.Channel("incidents")
	ts := w.Slack.Send(fakeslack.Draft{User: author, Channel: place, Text: "the plan"})
	ask := "STUB_TOOL " + link + ` {"permalink":"` + fakeslack.Permalink(place, ts, "") + `"}`
	w.Say(channel, user, root, ask)
	if text := w.Await(channel, root, 3)[2].Plain(); !strings.Contains(text, "Find the message with "+search) || strings.Contains(text, "the plan") {
		t.Errorf("a link to a channel without the requester: %s", text)
	}
	p.Stop()
	p = w.Start()
	w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: root, Text: ask})
	if text := w.Await(channel, root, 4)[3].Plain(); strings.Contains(text, search) || !strings.Contains(text, "They can join it or paste the message.") {
		t.Errorf("the same link after a restart: %s", text)
	}
	tools("a reply after a restart", last(), map[string]bool{link: true, threads: true, search: false})

	name, instructions, cron, zone := "Alerts", "List the open alerts.", "0 9 * * *", "UTC"
	one, err := w.Settings.AddTrigger(t.Context(), settings.SlackMember(fakeslack.TeamID, user), fakeslack.TeamID, channel, settings.Schedule,
		settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone})
	if err != nil {
		t.Fatal(err)
	}
	before := len(w.Model.Requests())
	if _, err := w.DB.Exec(t.Context(), "update triggers set next_run = now() where id = $1", one.ID); err != nil {
		t.Fatal(err)
	}
	p.Stop()
	p = w.Start()
	p.Until("the schedule", func() bool { return len(w.Model.Requests()) > before })
	tools("a schedule", last(), map[string]bool{link: false, threads: true, search: false, user_: true})
}
