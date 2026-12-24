package settings_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	member = "U0123456781"
	other  = "U0123456782"
)

var (
	page    = settings.Editor{Actor: admin}
	morning = time.Date(2026, 11, 30, 7, 30, 0, 0, time.UTC)
)

func schedule(name, instructions, cron, zone string) settings.TriggerEdit {
	creator := member
	return settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone, Creator: &creator}
}

func (b bench) next(id string) string {
	b.Helper()
	all, err := b.Triggers(b.Context(), team, channel, settings.Schedule)
	b.must(err)
	for _, one := range all {
		if one.ID == id {
			return one.NextRun.UTC().Format("Mon 15:04")
		}
	}
	b.Fatalf("no schedule %s", id)
	return ""
}

func timed(t *testing.T) (b bench, now *time.Time, woken *int) {
	t.Helper()
	b = newBench(t)
	b.turnOn(channel)
	at, count := morning, 0
	b.Now = func() time.Time { return at }
	b.Timed = func() { count++ }
	return b, &at, &count
}

func TestWhomAScheduleRunsAs(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-7")
	b, _, _ := timed(t)
	by := settings.SlackMember(team, member)
	theirs, err := b.AddTrigger(t.Context(), settings.SlackMember(team, other), team, channel, settings.Schedule, schedule("Theirs", "List the alerts.", "0 9 * * *", "UTC"))
	b.must(err)
	b.equal("a member adds as themselves", theirs.Creator, other)
	ours, err := b.AddTrigger(t.Context(), page, team, channel, settings.Schedule, schedule("Ours", "List the alerts.", "0 9 * * *", "UTC"))
	b.must(err)
	b.equal("an administrator names a person", ours.Creator, member)
	for _, c := range []struct {
		what string
		by   settings.Editor
		edit settings.TriggerEdit
		want string
	}{
		{"a member renames", by, settings.TriggerEdit{Name: new("Renamed")}, other},
		{"a member moves", by, settings.TriggerEdit{Cron: new("0 10 * * *")}, other},
		{"an administrator rewrites", page, settings.TriggerEdit{Instructions: new("List them all.")}, other},
		{"a member saves the same words", by, settings.TriggerEdit{Instructions: new(" List them all.\r\n")}, other},
		{"a member rewrites", by, settings.TriggerEdit{Instructions: new("List the open ones.")}, member},
	} {
		got, err := b.EditTrigger(t.Context(), c.by, team, channel, theirs.ID, c.edit)
		b.must(err)
		b.equal(c.what, got.Creator, c.want)
	}
	nobody := schedule("Nobody's", "List the alerts.", "0 9 * * *", "UTC")
	nobody.Creator = new("somebody")
	_, err = b.AddTrigger(t.Context(), page, team, channel, settings.Schedule, nobody)
	b.refused(err, "Enter the Slack user ID (U…) it runs as.")
}

func TestTheNextRunOfASchedule(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-4", "SCH-8", "SCH-9")
	b, now, woken := timed(t)
	one, err := b.AddTrigger(t.Context(), page, team, channel, settings.Schedule, schedule("Alerts", "List the alerts.", "0 9 * * *", "Europe/Berlin"))
	b.must(err)
	b.equal("at first", b.next(one.ID), "Mon 08:00")
	edit := func(e settings.TriggerEdit) {
		t.Helper()
		_, err := b.EditTrigger(t.Context(), page, team, channel, one.ID, e)
		b.must(err)
	}
	turn := func(on bool) {
		t.Helper()
		_, err := b.SwitchTrigger(t.Context(), page, team, channel, one.ID, on)
		b.must(err)
	}
	runNow := func() error {
		_, err := b.RunNow(t.Context(), page, team, channel, one.ID)
		return err
	}
	*now = now.Add(20 * time.Minute)
	b.must(runNow())
	b.equal("run now", b.next(one.ID), "Mon 07:50")
	edit(settings.TriggerEdit{Name: new("Open alerts"), Instructions: new("List the open alerts.")})
	b.equal("a new name", b.next(one.ID), "Mon 07:50")
	edit(settings.TriggerEdit{Zone: new("UTC")})
	b.equal("a new zone", b.next(one.ID), "Mon 09:00")
	edit(settings.TriggerEdit{Cron: new("0 10 * * *")})
	b.equal("a new pattern", b.next(one.ID), "Mon 10:00")
	turn(false)
	b.refused(runNow(), "Turn the schedule and its channel on to run it.")
	turn(true)
	b.equal("off and on before it was due", b.next(one.ID), "Mon 10:00")
	turn(false)
	*now = now.Add(4 * time.Hour)
	turn(true)
	b.equal("off while it was due", b.next(one.ID), "Tue 10:00")
	b.must(b.TurnOff(t.Context(), admin, team, channel))
	b.refused(runNow(), "Turn the schedule and its channel on to run it.")
	if *woken != 9 {
		t.Errorf("the scheduler heard of %d changes, want all 9", *woken)
	}
}

func TestRunNowWithoutBudget(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-8", "SCH-9")
	b, _, _ := timed(t)
	one, err := b.AddTrigger(t.Context(), page, team, channel, settings.Schedule, schedule("Alerts", "List the alerts.", "0 9 * * *", "UTC"))
	b.must(err)
	b.set("", "0")
	_, err = b.RunNow(t.Context(), page, team, channel, one.ID)
	b.refused(err, "This workspace has used its monthly budget.")
	b.equal("a refused run", b.next(one.ID), "Mon 09:00")
	b.set("", "")
	_, err = b.RunNow(t.Context(), page, team, channel, one.ID)
	b.must(err)
}

func TestChangesOfSchedulesAreRecorded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-10")
	b, _, _ := timed(t)
	by := settings.SlackMember(team, member)
	one, err := b.AddTrigger(t.Context(), by, team, channel, settings.Schedule, schedule("Alerts", "List the alerts.", "0 9 * * *", "UTC"))
	b.must(err)
	for _, change := range []func() error{
		func() error {
			_, err := b.EditTrigger(t.Context(), page, team, channel, one.ID, settings.TriggerEdit{Cron: new("0 10 * * *")})
			return err
		},
		func() error {
			_, err := b.EditTrigger(t.Context(), page, team, channel, one.ID, settings.TriggerEdit{Cron: new("0 10 * * *")})
			return err
		},
		func() error { _, err := b.RunNow(t.Context(), page, team, channel, one.ID); return err },
		func() error { _, err := b.SwitchTrigger(t.Context(), page, team, channel, one.ID, false); return err },
		func() error { _, err := b.SwitchTrigger(t.Context(), page, team, channel, one.ID, false); return err },
		func() error { _, err := b.SwitchTrigger(t.Context(), page, team, channel, one.ID, true); return err },
		func() error { _, err := b.DeleteTrigger(t.Context(), page, team, channel, one.ID); return err },
	} {
		b.must(change())
	}
	kept, err := b.AddTrigger(t.Context(), by, team, channel, settings.Schedule, schedule("Kept", "List the alerts.", "0 9 * * *", "UTC"))
	b.must(err)
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	whole := func(id, name, cron string) string {
		return fmt.Sprintf(`{"creator":%q,"cron":%q,"id":%q,"instructions":"List the alerts.","name":%q,"timezone":"UTC"}`, member, cron, id, name)
	}
	named := fmt.Sprintf(`{"id":%q,"name":"Alerts"}`, one.ID)
	var got []string
	all, err := b.Changes(t.Context(), 9)
	b.must(err)
	for _, c := range all {
		var detail map[string]any
		b.must(json.Unmarshal(c.Detail, &detail))
		if c.Action == "channel.delete" {
			detail = map[string]any{"schedules": detail["schedules"]}
		}
		raw, _ := json.Marshal(detail)
		if c.Target != team+"/"+channel {
			t.Errorf("%s of %s", c.Action, c.Target)
		}
		got = append(got, c.Actor+" "+c.Action+" "+string(raw))
	}
	before := whole(one.ID, "Alerts", "0 9 * * *")
	after := whole(one.ID, "Alerts", "0 10 * * *")
	b.equal("records", got[:8], []string{
		admin + ` channel.delete {"schedules":[` + whole(kept.ID, "Kept", "0 9 * * *") + `]}`,
		"slack:" + team + "/" + member + " schedule.create " + whole(kept.ID, "Kept", "0 9 * * *"),
		admin + " schedule.delete " + after,
		admin + " schedule.enable " + named,
		admin + " schedule.disable " + named,
		admin + " schedule.run " + named,
		admin + " schedule.update " + strings.Replace(after, `"timezone"`, `"previous":`+before+`,"timezone"`, 1),
		"slack:" + team + "/" + member + " schedule.create " + before,
	})
}

func TestWhatIsNoSchedule(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-18", "SCH-14", "SCH-15", "SCH-16")
	b, _, _ := timed(t)
	add := func(e settings.TriggerEdit) error {
		_, err := b.AddTrigger(t.Context(), page, team, channel, settings.Schedule, e)
		return err
	}
	for words, e := range map[string]settings.TriggerEdit{
		"The schedule name must not be empty.":                                  schedule(" ", "x", "0 9 * * *", "UTC"),
		"The schedule name must be 80 characters or fewer.":                     schedule(strings.Repeat("ä", 81), "x", "0 9 * * *", "UTC"),
		"The schedule name must be one line.":                                   schedule("a\nb", "x", "0 9 * * *", "UTC"),
		"The schedule instructions must not be empty.":                          schedule("x", "\r\n", "0 9 * * *", "UTC"),
		"The schedule instructions must be 4000 characters or fewer.":           schedule("x", strings.Repeat("ä", 4001), "0 9 * * *", "UTC"),
		"The schedule instructions must not contain control characters.":        schedule("x", "a\x00b", "0 9 * * *", "UTC"),
		"The schedule must not be empty.":                                       schedule("x", "x", "", "UTC"),
		"The schedule must be 100 characters or fewer.":                         schedule("x", "x", "0 9 * * "+strings.Repeat("1,", 60)+"1", "UTC"),
		"Give the schedule as five cron fields: minute hour day month weekday.": schedule("x", "x", "every day", "UTC"),
		`In the schedule, the weekday "MO-FR" is wrong; it takes 0-7 or SUN-SAT, with #1 to #5 or #L for one week of the month, and a range goes upwards.`: schedule("x", "x", "0 9 * * MO-FR", "UTC"),
		"Use * instead of ? in the schedule.":                     schedule("x", "x", "0 9 ? * *", "UTC"),
		"Give the time zone as an IANA name, e.g. Europe/Berlin.": schedule("x", "x", "0 9 * * *", "Mars/Base"),
		"The schedule never runs.":                                schedule("x", "x", "0 9 30 2 *", "UTC"),
		"Runs must be at least one hour apart.":                   schedule("x", "x", "0,59 9 * * *", "UTC"),
		"The time zone must not be empty.":                        schedule("x", "x", "0 9 * * *", ""),
	} {
		b.refused(add(e), words)
	}
	if err := add(schedule("x", "x", "0,59 9 1 1 *", "UTC")); err == nil {
		t.Error("runs of one day a year may be close")
	}
	b.must(add(schedule(strings.Repeat("ä", 80), strings.Repeat("ä", 4000), "0 * * * *", "UTC")))
	for range 9 {
		b.must(add(schedule("x", "x", "0 9 * * *", "UTC")))
	}
	b.refused(add(schedule("x", "x", "0 9 * * *", "UTC")), "A channel can have at most 10 schedules.")
	all, err := b.Triggers(t.Context(), team, channel, settings.Schedule)
	b.must(err)
	b.equal("schedules", len(all), 10)
	_, err = b.EditTrigger(t.Context(), page, team, channel, all[1].ID, settings.TriggerEdit{Cron: new("*/5 * * * *")})
	b.refused(err, "Runs must be at least one hour apart.")
	b.turnOn("C0000000002")
	for _, change := range []func(channel, id string) error{
		func(channel, id string) error {
			_, err := b.EditTrigger(t.Context(), page, team, channel, id, settings.TriggerEdit{Name: new("y")})
			return err
		},
		func(channel, id string) error {
			_, err := b.DeleteTrigger(t.Context(), page, team, channel, id)
			return err
		},
	} {
		for id, where := range map[string]string{all[0].ID: "C0000000002", "nothing": channel} {
			if err := change(where, id); !errors.Is(err, db.ErrNotFound) {
				t.Errorf("a change of %s in %s: %v", id, where, err)
			}
		}
	}
	again, err := b.Triggers(t.Context(), team, channel, settings.Schedule)
	b.must(err)
	b.equal("after what was refused", again, all)
}

func TestAWebhookKeepsItsAddress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "HOK-6", "HOK-8", "HOK-14", "HOK-17")
	b, _, _ := timed(t)
	words := func(name, instructions string) settings.TriggerEdit {
		return settings.TriggerEdit{Name: &name, Instructions: &instructions}
	}
	add := func(e settings.TriggerEdit) (settings.Trigger, error) {
		return b.AddTrigger(t.Context(), settings.SlackMember(team, other), team, channel, settings.Webhook, e)
	}
	for want, e := range map[string]settings.TriggerEdit{
		"The webhook name must not be empty.":                        words("", "x"),
		"The webhook name must be 80 characters or fewer.":           words(strings.Repeat("ä", 81), "x"),
		"The webhook name must be one line.":                         words("a\nb", "x"),
		"The webhook instructions must not be empty.":                words("x", " "),
		"The webhook instructions must be 4000 characters or fewer.": words("x", strings.Repeat("ä", 4001)),
	} {
		_, err := add(e)
		b.refused(err, want)
	}
	one, err := add(words("Builds", "Name the job."))
	b.must(err)
	for range 11 {
		_, err := add(words("Others", "x"))
		b.must(err)
	}
	answers := func(want bool) {
		t.Helper()
		_, err := settings.Hook(t.Context(), b.db, one.ID, one.Secret)
		if (err == nil) != want {
			t.Errorf("the address answers: %v", err)
		}
	}
	answers(true)
	moved, err := b.EditTrigger(t.Context(), page, team, channel, one.ID, settings.TriggerEdit{Name: new("Failed builds")})
	b.must(err)
	b.equal("the creator after a new name", moved.Creator, other)
	moved, err = b.EditTrigger(t.Context(), settings.SlackMember(team, member), team, channel, one.ID, settings.TriggerEdit{Instructions: new("Name them.")})
	b.must(err)
	b.equal("the creator after new instructions", moved.Creator, member)
	answers(true)
	_, err = b.EditTrigger(t.Context(), page, team, channel, one.ID, settings.TriggerEdit{Name: new(" ")})
	b.refused(err, "The webhook name must not be empty.")
	_, err = b.RunNow(t.Context(), page, team, channel, one.ID)
	b.refused(err, "Turn the schedule")
	_, err = b.SwitchTrigger(t.Context(), page, team, channel, one.ID, false)
	b.must(err)
	answers(false)
	_, err = b.SwitchTrigger(t.Context(), page, team, channel, one.ID, true)
	b.must(err)
	answers(true)
	_, err = b.DeleteTrigger(t.Context(), page, team, channel, one.ID)
	b.must(err)
	answers(false)
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	all, err := b.Changes(t.Context(), 7)
	b.must(err)
	var actions []string
	for _, c := range all {
		actions = append(actions, c.Action)
		if strings.Contains(string(c.Detail), one.Secret) || strings.Contains(string(c.Detail), "cron") {
			t.Errorf("%s records %s", c.Action, c.Detail)
		}
	}
	b.equal("actions", actions, []string{"channel.delete", "webhook.delete", "webhook.enable", "webhook.disable", "webhook.update", "webhook.update", "webhook.create"})
	var update struct {
		Creator, Instructions string
		Previous              struct{ Creator, Instructions string }
	}
	b.must(json.Unmarshal(all[4].Detail, &update))
	b.equal("the update", []string{update.Creator, update.Instructions, update.Previous.Creator, update.Previous.Instructions}, []string{member, "Name them.", other, "Name the job."})
	var gone struct{ Webhooks []map[string]string }
	b.must(json.Unmarshal(all[0].Detail, &gone))
	b.equal("what the channel had", len(gone.Webhooks), 11)
	b.equal("one of them", gone.Webhooks[0]["name"]+" "+gone.Webhooks[0]["instructions"]+" "+gone.Webhooks[0]["creator"], "Others x "+other)
}
