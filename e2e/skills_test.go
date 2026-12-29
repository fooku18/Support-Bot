package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestASkillThatChangesWhileARunUsesIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-5", "SKL-8")
	const taken = "This skill was changed or taken away"
	w := world.New(t)
	channel, user := w.Channel("alerts")
	k, err := w.Settings.AddSkill(t.Context(), rig.Actor, fakeslack.TeamID, channel, settings.SkillDraft{Slug: "triage", Description: "For alerts.", Instructions: "Synthetic first text.", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	edited, killed := make(chan struct{}), make(chan struct{})
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		switch len(w.Model.Requests()) {
		case 1:
			return fakemodel.Tool("load_skill", map[string]string{"slug": "triage"})
		case 2:
			<-edited
			return fakemodel.Tool("update_steps", map[string]any{"steps": []map[string]string{{"title": "look", "status": "in_progress"}, {"title": "tell", "status": "pending"}}})
		case 3:
			<-killed
		}
		return fakemodel.Text("done")
	})
	p := w.Start()
	root := w.Say(channel, user, "", "what now?")
	p.Until("a request with the skill", func() bool { return len(w.Model.Requests()) == 2 })
	_, err = w.Settings.SaveSkill(t.Context(), rig.Actor, fakeslack.TeamID, k.ID, 1, func(d *settings.SkillDraft) { d.Instructions = "Synthetic second text." })
	close(edited)
	if err != nil {
		t.Fatal(err)
	}
	p.Until("the next step", func() bool { return len(w.Model.Requests()) == 3 })
	p.Kill()
	close(killed)
	if err := w.Settings.DeleteSkill(t.Context(), rig.Actor, fakeslack.TeamID, k.ID, 2); err != nil {
		t.Fatal(err)
	}
	w.Start()
	w.Await(channel, root, 1)
	seen := w.Model.Requests()
	if len(seen) != 4 {
		t.Fatalf("%d requests to the model", len(seen))
	}
	for i, want := range []struct{ listed, first, taken bool }{{true, false, false}, {true, true, false}, {true, false, true}, {false, false, true}} {
		listed, text := strings.Contains(seen[i].SystemText(), "- triage: For alerts."), seen[i].AllText()
		if listed != want.listed || seen[i].HasTool("load_skill") != want.listed {
			t.Errorf("request %d lists the skill: %v", i+1, listed)
		}
		if strings.Contains(text, "Synthetic first text.") != want.first || strings.Contains(text, taken) != want.taken {
			t.Errorf("request %d reads %s", i+1, text)
		}
	}
}
