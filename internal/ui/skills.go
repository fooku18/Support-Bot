package ui

import (
	"net/http"
	"strconv"

	"lumi/internal/settings"
)

func (u *UI) addSkills() {
	const library, ofOne = "/workspaces/{team}/skills", "/workspaces/{team}/channels/{channel}/skills"
	u.link(ofWorkspace, member, "Skills", library, "skills")
	u.on("GET "+library, member, u.skills)
	for place, writer := range map[string]role{library: admin, ofOne: member} {
		u.on("GET "+place+"/new", writer, u.newSkill)
		u.on("POST "+place, writer, u.addSkill)
		u.on("GET "+place+"/{id}", member, u.skill)
		u.on("POST "+place+"/{id}", writer, u.saveSkill)
		u.on("POST "+place+"/{id}/delete", writer, u.deleteSkill)
	}
	u.addChannelSkills()
	u.addSkillsAPI()
}

func (v *visit) skillsOf(channel string) string {
	if channel == "" {
		return v.base() + "/skills"
	}
	return v.base() + "/channels/" + channel + "/skills"
}

func (v *visit) skillPath(k settings.Skill) string { return v.skillsOf(k.ChannelID) + "/" + k.ID }

func onOrOff(on bool) state {
	if on {
		return state{"good", "On", ""}
	}
	return state{"idle", "Off", ""}
}

type skillRow struct {
	settings.Skill
	Path, Where string
	State       state
}

func (u *UI) skills(v *visit) error {
	all, err := u.Settings.Skills(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	known, err := u.names(v, v.Workspace.TeamID)
	if err != nil {
		return err
	}
	rows := make([]skillRow, 0, len(all))
	for _, k := range all {
		where := count(len(k.ChosenBy), "channel")
		if k.ChannelID != "" {
			where = known.of(k.ChannelID) + " only"
		} else if k.Everywhere {
			where = "All channels"
		}
		rows = append(rows, skillRow{k, v.skillPath(k), where, onOrOff(k.Enabled)})
	}
	return v.show("skills", page{Title: "Skills", Sub: "Instructions for one kind of task. The assistant sees what each is for, and reads the whole text when a task needs it.", Data: rows})
}

type skillPage struct {
	settings.Skill
	Path, Channel  string
	Stored, Locked string
	Used           []link
}

func (v *visit) writesSkills() error {
	if channel := v.PathValue("channel"); channel != "" {
		return v.mustBeInChannel(channel, "skills")
	}
	if !v.Session.Admin {
		return &refusal{http.StatusForbidden, "Only administrators change the skills of the library."}
	}
	return nil
}

func (u *UI) newSkill(v *visit) error {
	channel := v.PathValue("channel")
	if channel != "" {
		if _, err := u.Settings.Choices(v.Context(), v.Workspace.TeamID, channel); err != nil {
			return err
		}
	}
	if v.Problem == "" {
		if err := v.writesSkills(); err != nil {
			return err
		}
	}
	return u.showSkill(v, settings.Skill{ChannelID: channel, SkillDraft: settings.SkillDraft{Enabled: true}}, "")
}

func (u *UI) skill(v *visit) error {
	k, err := u.skillHere(v)
	if err != nil {
		return err
	}
	if v.Problem != "" {
		return u.showSkill(v, k, "")
	}
	locked := ""
	if err := v.writesSkills(); err != nil {
		status, reason := explain(err)
		if status == http.StatusInternalServerError {
			return err
		}
		locked = reason
	}
	return u.showSkill(v, k, locked)
}

func (u *UI) skillHere(v *visit) (settings.Skill, error) {
	k, err := u.Settings.Skill(v.Context(), v.Workspace.TeamID, v.PathValue("id"))
	if err == nil && k.ChannelID != v.PathValue("channel") {
		return k, errMissing
	}
	return k, err
}

func (u *UI) showSkill(v *visit, k settings.Skill, locked string) error {
	known, err := u.names(v, v.Workspace.TeamID)
	if err != nil {
		return err
	}
	out := page{Title: k.Slug, Back: &link{Title: "Skills", Path: v.skillsOf("")}}
	data := skillPage{Path: v.skillPath(k), Stored: k.Instructions, Locked: locked}
	if k.ID == "" {
		out.Title, data.Path = "New skill", v.skillsOf(k.ChannelID)
	} else {
		now := onOrOff(k.Enabled)
		out.State = &now
	}
	if k.ChannelID != "" {
		data.Channel = known.of(k.ChannelID)
		out.Back = &link{Title: "Tools of " + data.Channel, Path: v.channelBase() + "/tools"}
	}
	for _, id := range k.ChosenBy {
		data.Used = append(data.Used, link{Title: known.of(id), Path: v.base() + "/channels/" + id + "/tools"})
	}
	if edited := v.PostFormValue("instructions"); v.Problem != "" && v.PostFormValue("revision") == strconv.Itoa(k.Revision) {
		v.readSkill(&k.SkillDraft)
	} else if plain(edited) != plain(v.PostFormValue("was_instructions")) {
		k.Instructions = edited
	}
	data.Skill = k
	out.Data = data
	return v.show("skill", out)
}

func (v *visit) readSkill(d *settings.SkillDraft) {
	*d = settings.SkillDraft{
		Slug: v.PostFormValue("slug"), Description: v.PostFormValue("description"), Instructions: v.PostFormValue("instructions"),
		Everywhere: v.PostFormValue("scope") == "all", Enabled: v.PostFormValue("enabled") == "true",
	}
}

func (u *UI) addSkill(v *visit) error {
	var k settings.Skill
	err := v.writesSkills()
	if err == nil {
		var draft settings.SkillDraft
		v.readSkill(&draft)
		k, err = u.Settings.AddSkill(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), draft)
	}
	if err != nil {
		return v.again(err, u.newSkill)
	}
	notice := "Skill created."
	if k.Selectable() {
		notice += " Now choose it on the tools page of a channel."
	}
	return v.done(v.skillPath(k), notice)
}

func (v *visit) revision() int {
	n, _ := strconv.Atoi(v.FormValue("revision"))
	return n
}

func (u *UI) saveSkill(v *visit) error {
	k, err := u.skillHere(v)
	if err != nil {
		return err
	}
	saved := false
	if err = v.writesSkills(); err == nil {
		saved, err = u.Settings.SaveSkill(v.Context(), v.Actor(), k.TeamID, k.ID, v.revision(), v.readSkill)
	}
	if err != nil {
		return v.again(err, u.skill)
	}
	return v.done(v.skillPath(k), savedOr(saved))
}

func (u *UI) deleteSkill(v *visit) error {
	k, err := u.skillHere(v)
	if err == nil {
		err = v.writesSkills()
	}
	if err != nil {
		return err
	}
	if err := u.Settings.DeleteSkill(v.Context(), v.Actor(), k.TeamID, k.ID, v.revision()); err != nil {
		return v.again(err, u.skill)
	}
	to := v.skillsOf("")
	if k.ChannelID != "" {
		to = v.channelBase() + "/tools"
	}
	return v.done(to, "Skill "+k.Slug+" deleted.")
}
