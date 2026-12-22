package ui

import (
	"slices"
	"strings"

	"lumi/internal/settings"
)

func (u *UI) addChannelSkills() {
	u.addCard("channel-tools", "channelskills", u.channelSkills)
	u.on("POST /workspaces/{team}/channels/{channel}/tools/skills", member, u.chooseSkills)
}

type skillChoice struct {
	settings.Skill
	Path            string
	Chosen, Checked bool
}

type channelSkillsCard struct {
	Tools, Library, New   string
	Own, General, Choices []skillChoice
}

func (u *UI) channelSkills(v *visit) (any, error) {
	all, err := u.Settings.Skills(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	channel := v.PathValue("channel")
	out := channelSkillsCard{Tools: v.channelBase() + "/tools", Library: v.skillsOf("")}
	if v.Session.Admin || v.Session.Single {
		out.New = v.skillsOf(channel) + "/new"
	}
	for _, k := range all {
		one := skillChoice{Skill: k, Path: v.skillPath(k), Chosen: slices.Contains(k.ChosenBy, channel)}
		if one.Checked = one.Chosen; v.Problem != "" && v.PostForm.Has("was_"+k.ID) {
			one.Checked = v.PostFormValue(k.ID) == "true"
		}
		switch {
		case k.ChannelID == channel:
			out.Own = append(out.Own, one)
		case k.Everywhere && k.Enabled:
			out.General = append(out.General, one)
		case k.Selectable() && (k.Enabled || one.Chosen):
			out.Choices = append(out.Choices, one)
		}
	}
	return out, nil
}

func (u *UI) chooseSkills(v *visit) error {
	changed := map[string]bool{}
	for field := range v.PostForm {
		id, shown := strings.CutPrefix(field, "was_")
		if now := v.PostFormValue(id); shown && now != v.PostFormValue(field) {
			changed[id] = now == "true"
		}
	}
	saved, err := u.Settings.ChooseSkills(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), func(chosen []string) ([]string, error) {
		for id, wanted := range changed {
			chosen = slices.DeleteFunc(chosen, func(one string) bool { return one == id })
			if wanted {
				chosen = append(chosen, id)
			}
		}
		return chosen, nil
	})
	if err != nil {
		return v.again(err, u.channelTools)
	}
	return v.done(v.channelBase()+"/tools", savedOr(saved))
}
