package settings_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const second = "C0123456780"

func triage(slug string) settings.SkillDraft {
	return settings.SkillDraft{Slug: slug, Description: "How to triage.", Instructions: "Look at the logs.", Enabled: true}
}

func general(slug string) settings.SkillDraft {
	d := triage(slug)
	d.Everywhere = true
	return d
}

func (b bench) skill(of string, d settings.SkillDraft) settings.Skill {
	b.Helper()
	k, err := b.AddSkill(b.Context(), admin, team, of, d)
	b.must(err)
	return k
}

func (b bench) editSkill(k settings.Skill, edit func(*settings.SkillDraft)) error {
	b.Helper()
	now, err := b.Skill(b.Context(), team, k.ID)
	b.must(err)
	_, err = b.SaveSkill(b.Context(), admin, team, k.ID, now.Revision, edit)
	return err
}

func (b bench) take(id string, skills ...settings.Skill) error {
	_, err := b.ChooseSkills(b.Context(), admin, team, id, func([]string) ([]string, error) {
		out := []string{}
		for _, k := range skills {
			out = append(out, k.ID)
		}
		return out, nil
	})
	return err
}

func (b bench) active(id string) []string {
	b.Helper()
	list, err := settings.ActiveSkills(b.Context(), b.db, team, id)
	b.must(err)
	out := []string{}
	for _, k := range list {
		out = append(out, k.Slug)
	}
	return out
}

func (b bench) latest() (settings.Change, map[string]any) {
	b.Helper()
	list, err := b.Changes(b.Context(), 1)
	b.must(err)
	detail := map[string]any{}
	b.must(json.Unmarshal(list[0].Detail, &detail))
	return list[0], detail
}

func TestWhichSkillsAChannelHas(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-1", "SKL-2", "SKL-3")
	b := newBench(t)
	b.turnOn(channel)
	b.turnOn(second)
	everywhere, chosen := b.skill("", general("zebra")), b.skill("", triage("chosen"))
	b.skill("", triage("unused"))
	own := b.skill(channel, triage("a-own"))
	b.must(b.take(channel, chosen))
	b.equal("skills of the channel", b.active(channel), []string{"a-own", "chosen", "zebra"})
	b.equal("skills of the other channel", b.active(second), []string{"zebra"})

	b.refused(b.take(second, own), `The skill "a-own" belongs to a channel, so no channel can choose it.`)
	b.refused(b.take(second, everywhere), `The skill "zebra" counts in all channels already.`)
	b.refused(b.editSkill(own, func(d *settings.SkillDraft) { d.Everywhere = true }), "A skill of a channel counts only in this channel.")
	_, err := b.AddSkill(t.Context(), admin, team, channel, general("mine"))
	b.refused(err, "A skill of a channel counts only in this channel.")
	b.refused(b.take(second, settings.Skill{ID: "sk-0000000000000000"}), "This workspace has no skill")
	if _, err := b.AddSkill(t.Context(), admin, team, "C0123456781", triage("nowhere")); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a skill for a channel without settings: %v", err)
	}

	for _, k := range []settings.Skill{everywhere, chosen, own} {
		b.must(b.editSkill(k, func(d *settings.SkillDraft) { d.Enabled = false }))
	}
	b.equal("while they are off", b.active(channel), []string{})
	b.refused(b.take(second, chosen), `Turn the skill "chosen" on before a channel chooses it.`)
	b.must(b.take(channel, chosen))
	for _, k := range []settings.Skill{everywhere, chosen, own} {
		b.must(b.editSkill(k, func(d *settings.SkillDraft) { d.Enabled = true }))
	}
	b.equal("turned on again", b.active(channel), []string{"a-own", "chosen", "zebra"})

	b.must(b.editSkill(chosen, func(d *settings.SkillDraft) { d.Everywhere = true }))
	b.equal("for all channels", b.active(second), []string{"chosen", "zebra"})
	b.must(b.editSkill(chosen, func(d *settings.SkillDraft) { d.Everywhere = false }))
	b.equal("the choice after all channels", b.active(channel), []string{"a-own", "zebra"})
}

func TestSkillsGoWithTheirChannelAndWorkspace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-4")
	b := newBench(t)
	b.turnOn(channel)
	chosen := b.skill("", triage("chosen"))
	b.skill(channel, triage("own"))
	b.must(b.take(channel, chosen))
	b.must(b.TurnOff(t.Context(), admin, team, channel))
	b.turnOn(channel)
	b.equal("after off and on", b.active(channel), []string{"chosen", "own"})

	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	_, detail := b.latest()
	b.equal("the record of the reset", detail["skills"], []any{"own"})
	b.turnOn(channel)
	b.equal("after the reset", b.active(channel), []string{})
	left, err := b.Skills(t.Context(), team)
	b.must(err)
	if len(left) != 1 || left[0].Slug != "chosen" || len(left[0].ChosenBy) != 0 {
		t.Errorf("after the reset there are %+v", left)
	}

	b.must(b.take(channel, chosen))
	b.must(b.DeleteSkill(t.Context(), admin, team, chosen.ID, 1))
	b.equal("after deleting the skill", b.active(channel), []string{})
	b.skill("", triage("last"))
	b.must(b.RemoveWorkspace(t.Context(), admin, team))
	b.must(b.Pair(t.Context(), admin, paired, "first-token"))
	left, err = b.Skills(t.Context(), team)
	b.must(err)
	b.equal("skills after removing the workspace", len(left), 0)
}

func TestTheRecordOfSkills(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-14")
	b := newBench(t)
	b.turnOn(channel)
	own := b.skill(channel, triage("own"))
	record := func(what, action, place string, want map[string]any) {
		t.Helper()
		c, detail := b.latest()
		b.equal(what, []string{c.Actor, c.Action, c.Target}, []string{admin, action, team + "/" + place})
		b.equal(what, detail, want)
	}
	created := map[string]any{"slug": "own", "description": "How to triage.", "instructions": "Look at the logs.", "allChannels": false, "enabled": true, "channel": channel}
	record("creating", "skill.create", own.ID, created)
	b.must(b.editSkill(own, func(d *settings.SkillDraft) { d.Instructions = "Ask first." }))
	record("changing", "skill.update", own.ID, map[string]any{"instructions": map[string]any{"from": "Look at the logs.", "to": "Ask first."}})
	b.must(b.DeleteSkill(t.Context(), admin, team, own.ID, 2))
	created["instructions"] = "Ask first."
	record("deleting", "skill.delete", own.ID, created)
	one, two := b.skill("", triage("one")), b.skill("", triage("two"))
	b.must(b.take(channel, one))
	b.must(b.take(channel, two))
	record("choosing", "skill.assign", channel, map[string]any{"from": []any{"one"}, "to": []any{"two"}})

	before, _ := b.latest()
	b.must(b.take(channel, two))
	b.must(b.editSkill(two, func(d *settings.SkillDraft) { d.Description = " How  to\ntriage. " }))
	if after, _ := b.latest(); after.ID != before.ID {
		t.Errorf("a save that changes nothing is recorded: %+v", after)
	}
}

func TestASkillThatAColleagueChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-13")
	b := newBench(t)
	k := b.skill("", triage("shared"))
	b.must(b.editSkill(k, func(d *settings.SkillDraft) { d.Instructions = "Theirs." }))
	const overtaken = "This skill changed in the meantime. Look at it again first."
	_, err := b.SaveSkill(t.Context(), admin, team, k.ID, k.Revision, func(d *settings.SkillDraft) { d.Instructions = "Mine." })
	b.refused(err, overtaken)
	b.refused(b.DeleteSkill(t.Context(), admin, team, k.ID, k.Revision), overtaken)
	now, err := b.Skill(t.Context(), team, k.ID)
	b.must(err)
	if now.Instructions != "Theirs." || now.Revision != 2 {
		t.Errorf("stored is %+v", now)
	}
}

func TestWhatASkillMayHold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-17")
	b := newBench(t)
	b.turnOn(channel)
	longest := settings.SkillDraft{Slug: " " + strings.ToUpper(strings.Repeat("a", 64)), Description: strings.Repeat("ü", 256), Instructions: "\r\n1.\tLook.\r\n2. " + strings.Repeat("🚨", 7988) + "\n", Enabled: true}
	k := b.skill("", longest)
	if k.Slug != strings.Repeat("a", 64) || k.Instructions != "1.\tLook.\n2. "+strings.Repeat("🚨", 7988) {
		t.Errorf("stored is %.40q %.40q", k.Slug, k.Instructions)
	}
	b.skill(channel, triage("taken"))
	for name, c := range map[string]struct {
		change func(*settings.SkillDraft)
		says   string
	}{
		"no slug":           {func(d *settings.SkillDraft) { d.Slug = "" }, "A slug has 1 to 64"},
		"a long slug":       {func(d *settings.SkillDraft) { d.Slug = strings.Repeat("a", 65) }, "A slug has 1 to 64"},
		"a hyphen in front": {func(d *settings.SkillDraft) { d.Slug = "-a" }, "A slug has 1 to 64"},
		"a line in a slug":  {func(d *settings.SkillDraft) { d.Slug = "a\nb" }, "A slug has 1 to 64"},
		"a taken slug":      {func(d *settings.SkillDraft) { d.Slug = "taken" }, `already has a skill with the slug "taken", in its library or in one of its channels.`},
		"no description":    {func(d *settings.SkillDraft) { d.Description = " \n" }, "The description is missing."},
		"a long one":        {func(d *settings.SkillDraft) { d.Description = strings.Repeat("a", 257) }, "The description has 257 characters; at most 256"},
		"no instructions":   {func(d *settings.SkillDraft) { d.Instructions = " \n" }, "The instructions are missing."},
		"long instructions": {func(d *settings.SkillDraft) { d.Instructions = strings.Repeat("a", 8001) }, "The instructions have 8001 characters; at most 8000"},
		"a control":         {func(d *settings.SkillDraft) { d.Instructions = "a\x1bb" }, "control character"},
		"another control":   {func(d *settings.SkillDraft) { d.Description = "a\x01b" }, "control character"},
	} {
		d := triage("fine")
		c.change(&d)
		_, err := b.AddSkill(t.Context(), admin, team, "", d)
		if err == nil {
			t.Errorf("%s is accepted", name)
			continue
		}
		b.refused(err, c.says)
		b.refused(b.editSkill(k, func(now *settings.SkillDraft) { *now = d }), c.says)
	}
}

func TestAtMostSixteenSkillsCountInAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-18")
	b := newBench(t)
	b.turnOn(channel)
	b.turnOn(second)
	b.must(b.TurnOff(t.Context(), admin, team, channel))
	chosen := make([]settings.Skill, 17)
	for i := range chosen {
		chosen[i] = b.skill("", triage(fmt.Sprintf("chosen-%02d", i)))
	}
	b.refused(b.take(channel, chosen...), "#alerts would have 17 skills; at most 16 are possible.")
	b.must(b.take(channel, chosen[:15]...))
	last := b.skill("", general("general"))
	b.equal("the skills of the channel", len(b.active(channel)), 16)
	const full = "#alerts would have 17 skills"
	_, err := b.AddSkill(t.Context(), admin, team, "", general("one-more"))
	b.refused(err, full)
	_, err = b.AddSkill(t.Context(), admin, team, channel, triage("own"))
	b.refused(err, full)
	b.refused(b.editSkill(chosen[16], func(d *settings.SkillDraft) { d.Everywhere = true }), full)
	off := triage("own")
	off.Enabled = false
	own := b.skill(channel, off)
	b.refused(b.editSkill(own, func(d *settings.SkillDraft) { d.Enabled = true }), full)
	b.must(b.take(second, chosen[:15]...))

	_, err = b.db.Exec(t.Context(), "insert into channel_skills values ($1, $2, $3), ($1, $2, $4)", team, channel, chosen[15].ID, chosen[16].ID)
	b.must(err)
	b.must(b.take(channel, chosen[:16]...))
	b.must(b.editSkill(last, func(d *settings.SkillDraft) { d.Enabled = false }))
	b.equal("after making room", len(b.active(channel)), 16)

	b.must(b.RemoveWorkspace(t.Context(), admin, team))
	b.must(b.Pair(t.Context(), admin, paired, "first-token"))
	for i := range 16 {
		b.skill("", general(fmt.Sprintf("general-%02d", i)))
	}
	_, err = b.AddSkill(t.Context(), admin, team, "", general("one-more"))
	b.refused(err, "Every channel would have 17 skills")
}

func TestSkillsChangedAtTheSameTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-17", "SKL-18")
	b := newBench(t)
	b.turnOn(channel)
	for i := range 12 {
		b.skill("", general(fmt.Sprintf("general-%02d", i)))
	}
	var all sync.WaitGroup
	errs := make([]error, 16)
	for i := range errs {
		all.Go(func() {
			_, errs[i] = b.AddSkill(t.Context(), admin, team, channel, triage(fmt.Sprintf("own-%d", i/2)))
		})
	}
	all.Wait()
	made := 0
	for _, err := range errs {
		if err == nil {
			made++
			continue
		}
		b.refused(err, "")
	}
	got := b.active(channel)
	if made != 4 || len(got) != 16 || len(slices.Compact(got)) != 16 {
		t.Errorf("%d were created, now there are %q", made, got)
	}
}
