package ui

import (
	"context"
	"errors"
	"net/http"
	"time"

	"lumi/internal/cron"
	"lumi/internal/settings"
)

var triggerTitles = map[string]string{settings.Schedule: "Schedule", settings.Webhook: "Webhook"}

func (u *UI) addTriggers() {
	for _, kind := range []string{settings.Schedule, settings.Webhook} {
		all := "/workspaces/{team}/channels/{channel}/" + kind + "s"
		of := func(do func(v *visit, kind string) error) func(*visit) error {
			return func(v *visit) error { return do(v, kind) }
		}
		u.link(ofChannel, member, triggerTitles[kind]+"s", all, "")
		u.on("GET "+all, member, of(u.triggers))
		u.on("GET "+all+"/new", member, of(u.newTrigger))
		u.on("POST "+all, member, of(u.addTrigger))
		u.on("GET "+all+"/{id}", member, of(u.trigger))
		u.on("POST "+all+"/{id}", member, of(u.saveTrigger))
		u.on("POST "+all+"/{id}/enabled", member, of(u.switchTrigger))
		u.on("POST "+all+"/{id}/delete", member, of(u.deleteTrigger))
	}
	u.on("POST /workspaces/{team}/channels/{channel}/schedules/{id}/run", member, u.runSchedule)
}

func (v *visit) triggersPath(kind string) string { return v.channelBase() + "/" + kind + "s" }

type triggerRow struct {
	settings.Trigger
	Path, RunsAs, Next string
	State              state
}

func (u *UI) triggerRows(v *visit, c settings.Channel, all ...settings.Trigger) []triggerRow {
	creators := make([]string, len(all))
	for i, t := range all {
		creators[i] = t.Creator
	}
	person := u.people(v.Context(), c.TeamID, creators)
	rows := make([]triggerRow, len(all))
	for i, t := range all {
		rows[i] = triggerRow{Trigger: t, Path: v.triggersPath(t.Kind) + "/" + t.ID, RunsAs: person(t.Creator), State: state{"idle", "Off", ""}}
		if t.Enabled {
			rows[i].State = state{"good", "On", ""}
		}
		if t.Kind == settings.Schedule {
			rows[i].Next = nextRun(t, c, u.Now())
		}
	}
	return rows
}

func nextRun(t settings.Trigger, c settings.Channel, now time.Time) string {
	zone, err := cron.Zone(t.Zone)
	switch {
	case !t.Enabled:
		return "once it is turned on"
	case !c.Enabled || c.Waits():
		return "once the assistant answers in this channel"
	case t.NextRun == nil || err != nil:
		return "never"
	case !t.NextRun.After(now):
		return "now"
	}
	return t.NextRun.In(zone).Format("Mon 2 Jan 2006, 15:04") + " (" + t.Zone + ")"
}

func (u *UI) triggers(v *visit, kind string) error {
	return u.showChannel(v, kind+"s", func(p *channelPage) error {
		all, err := u.Settings.Triggers(v.Context(), p.TeamID, p.ChannelID, kind)
		if err != nil {
			return err
		}
		p.Triggers = u.triggerRows(v, p.Channel, all...)
		p.Locked, err = v.lockedOut("change its " + kind + "s")
		return err
	})
}

func (u *UI) storedTrigger(v *visit, kind string) (settings.Trigger, error) {
	return u.Settings.Trigger(v.Context(), v.Workspace.TeamID, v.PathValue("channel"), kind, v.PathValue("id"))
}

func (u *UI) newTrigger(v *visit, kind string) error {
	channel := v.PathValue("channel")
	if _, err := u.Settings.Choices(v.Context(), v.Workspace.TeamID, channel); err != nil {
		return err
	}
	if v.Problem == "" {
		if err := v.mustBeInChannel(channel, kind+"s"); err != nil {
			return err
		}
	}
	return u.showTrigger(v, settings.Trigger{Kind: kind}, "", "")
}

func (u *UI) trigger(v *visit, kind string) error {
	t, err := u.storedTrigger(v, kind)
	locked := ""
	if err == nil && v.Problem == "" {
		locked, err = v.lockedOut("change its " + kind + "s")
	}
	if err != nil {
		return err
	}
	return u.showTrigger(v, t, locked, "")
}

type triggerPage struct {
	triggerRow
	Seen, Stored    string
	Locked, Address string
	MayRun          bool
}

func (u *UI) showTrigger(v *visit, t settings.Trigger, locked, address string) error {
	team, channel := v.Workspace.TeamID, v.PathValue("channel")
	c, err := u.Settings.Channel(v.Context(), team, channel)
	if err != nil {
		return err
	}
	known, err := u.names(v, team)
	if err != nil {
		return err
	}
	data := triggerPage{Seen: t.Fingerprint(), Stored: t.Instructions, Locked: locked, Address: address, MayRun: t.Kind == settings.Schedule && t.Enabled && c.Enabled && !c.Waits()}
	out := page{Back: &link{Title: triggerTitles[t.Kind] + "s of " + known.of(channel), Path: v.triggersPath(t.Kind)}}
	if t.ID == "" {
		out.Title, data.Path = "Add a "+t.Kind, v.triggersPath(t.Kind)
	} else {
		data.triggerRow = u.triggerRows(v, c, t)[0]
		out.Title, out.State, out.Sub = t.Name, &data.State, "Runs as "+data.RunsAs+"."
		if data.Next != "" {
			out.Sub = "Next run: " + data.Next + ". " + out.Sub
		}
	}
	data.Trigger = t
	v.retype(&data)
	out.Data = data
	if err := v.Context().Err(); err != nil {
		return err
	}
	return v.show("trigger", out)
}

func (v *visit) retype(p *triggerPage) {
	if v.Problem == "" || !v.PostForm.Has("instructions") {
		return
	}
	edited, seen, was := v.PostFormValue("instructions"), v.PostFormValue("fingerprint"), v.PostFormValue("was_instructions")
	if v.status == http.StatusConflict && seen != p.Seen {
		if plain(edited) != plain(was) {
			p.Instructions = edited
		}
		return
	}
	p.Seen, p.Stored = seen, was
	p.Name, p.Instructions, p.Cron, p.Zone, p.Creator = v.PostFormValue("name"), edited, v.PostFormValue("cron"), v.PostFormValue("timezone"), v.PostFormValue("creator")
}

func (v *visit) triggerEdit() settings.TriggerEdit {
	typed := func(name string) *string {
		text := v.PostFormValue(name)
		return &text
	}
	return settings.TriggerEdit{Name: typed("name"), Instructions: typed("instructions"), Cron: typed("cron"), Zone: typed("timezone"), Creator: typed("creator"), Seen: typed("fingerprint")}
}

func (u *UI) createTrigger(v *visit, kind string) (settings.Trigger, error) {
	channel := v.PathValue("channel")
	by, err := v.editor(channel, kind+"s")
	if err != nil {
		return settings.Trigger{}, err
	}
	draft, err := settings.Trigger{Kind: kind}.Edited(by, v.triggerEdit(), u.Now())
	if err == nil && v.Session.Admin {
		err = v.mustHaveMember(channel, draft.Creator)
	}
	if err != nil {
		return draft, err
	}
	return u.Settings.AddTrigger(v.Context(), by, v.Workspace.TeamID, channel, kind, v.triggerEdit())
}

func (u *UI) addTrigger(v *visit, kind string) error {
	t, err := u.createTrigger(v, kind)
	if err != nil {
		return v.again(err, func(v *visit) error { return u.newTrigger(v, kind) })
	}
	if kind == settings.Webhook {
		err := u.showTrigger(v, t, "", u.PublicURL+t.Path())
		if err != nil {
			_, failed := u.Settings.DeleteTrigger(context.WithoutCancel(v.Context()), settings.Editor{Actor: v.Actor()}, t.TeamID, t.ChannelID, t.ID)
			return errors.Join(err, failed)
		}
		return nil
	}
	return v.done(v.triggersPath(kind)+"/"+t.ID, "Schedule added.")
}

func (u *UI) changeTrigger(v *visit, kind string, change func(by settings.Editor, t settings.Trigger) (to, notice string, err error)) error {
	t, err := u.storedTrigger(v, kind)
	if err != nil {
		return err
	}
	var to, notice string
	by, err := v.editor(t.ChannelID, kind+"s")
	if err == nil {
		to, notice, err = change(by, t)
	}
	if err != nil {
		return v.again(err, func(v *visit) error { return u.trigger(v, kind) })
	}
	return v.done(v.triggersPath(kind)+to, notice)
}

func (u *UI) saveTrigger(v *visit, kind string) error {
	return u.changeTrigger(v, kind, func(by settings.Editor, t settings.Trigger) (string, string, error) {
		now, err := u.Settings.EditTrigger(v.Context(), by, t.TeamID, t.ChannelID, t.ID, v.triggerEdit())
		notice := "Nothing was changed."
		if now.Fingerprint() != v.PostFormValue("fingerprint") {
			notice = "Saved. The next run uses it."
		}
		return "/" + t.ID, notice, err
	})
}

func (u *UI) switchTrigger(v *visit, kind string) error {
	return u.changeTrigger(v, kind, func(by settings.Editor, t settings.Trigger) (string, string, error) {
		on := v.PostFormValue("enabled") == "true"
		_, err := u.Settings.SwitchTrigger(v.Context(), by, t.TeamID, t.ChannelID, t.ID, on)
		return "/" + t.ID, map[bool]string{true: "Turned on.", false: "Turned off."}[on], err
	})
}

func (u *UI) runSchedule(v *visit) error {
	return u.changeTrigger(v, settings.Schedule, func(by settings.Editor, t settings.Trigger) (string, string, error) {
		_, err := u.Settings.RunNow(v.Context(), by, t.TeamID, t.ChannelID, t.ID)
		return "/" + t.ID, "It runs now. Its message appears in the channel, or nothing when the instructions say so.", err
	})
}

func (u *UI) deleteTrigger(v *visit, kind string) error {
	return u.changeTrigger(v, kind, func(by settings.Editor, t settings.Trigger) (string, string, error) {
		_, err := u.Settings.DeleteTrigger(v.Context(), by, t.TeamID, t.ChannelID, t.ID)
		return "", triggerTitles[kind] + " deleted.", err
	})
}
