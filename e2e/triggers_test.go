package e2e

import (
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

func TestAFollowUpAfterARestart(t *testing.T) {
	spec.Covers(t, "FUP-3", "FUP-10")
	t.Parallel()
	w := world.New(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	at := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	root := w.Say(channel, user, "", `STUB_TOOL schedule_followup {"at":"`+at+`","instruction":"STUB_REPLY in time"}`)
	w.Await(channel, root, 1)
	p.Stop()
	if _, err := w.DB.Exec(t.Context(), "update followups set due_at = now() - interval '5 minutes'"); err != nil {
		t.Fatal(err)
	}
	w.Start()
	if text := w.Await(channel, root, 2)[1].Plain(); !strings.Contains(text, "in time") {
		t.Fatalf("answer: %s", text)
	}
	all := w.Model.Requests()
	last := all[len(all)-1]
	if !last.HasTool("stay_silent") {
		t.Error("it cannot stay silent")
	}
	for _, name := range []string{"update_steps", "schedule_followup", "ask_user"} {
		if last.HasTool(name) {
			t.Errorf("a follow-up has the tool %s", name)
		}
	}
}

func TestAScheduleAfterARestart(t *testing.T) {
	spec.Covers(t, "SCH-2", "SCH-12")
	t.Parallel()
	w := world.New(t)
	channel, user := w.Channel("alerts")
	name, instructions, cron, zone := "Alerts", "List the open alerts.", "0 9 * * *", "UTC"
	one, err := w.Settings.AddTrigger(t.Context(), settings.SlackMember(fakeslack.TeamID, user), fakeslack.TeamID, channel, settings.Schedule,
		settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.DB.Exec(t.Context(), "update triggers set next_run = now() - interval '5 minutes'"); err != nil {
		t.Fatal(err)
	}
	cut := make(chan struct{})
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		<-cut
		return fakemodel.Text("None is open.")
	})
	p := w.Start()
	p.Until("the request to the model", func() bool { return len(w.Model.Requests()) == 1 })
	p.Kill()
	close(cut)
	w.Start()
	posted := func() (n int) {
		for _, m := range w.Slack.Channel(channel) {
			if m.FromApp() && m.ThreadTS == "" && strings.Contains(m.Plain(), "None is open.") {
				n++
			}
		}
		return n
	}
	rig.Eventually(t, "the post", func() bool { return posted() == 1 })
	rig.Eventually(t, "the end of the run", func() bool {
		var ended bool
		w.DB.QueryRow(t.Context(), "select count(*) = 1 from runs where origin = $1 and state = 'done'", one.ID).Scan(&ended)
		return ended
	})
	if n := posted(); n != 1 {
		t.Fatalf("%d posts", n)
	}
	all := w.Model.Requests()
	last := all[len(all)-1]
	if !last.HasTool("stay_silent") {
		t.Error("it cannot stay silent")
	}
	for _, name := range []string{"update_steps", "schedule_followup", "channel_schedules", "ask_user"} {
		if last.HasTool(name) {
			t.Errorf("the run of a schedule has the tool %s", name)
		}
	}
}
