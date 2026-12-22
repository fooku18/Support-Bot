package e2e

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/world"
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
