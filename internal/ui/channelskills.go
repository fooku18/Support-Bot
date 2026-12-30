package ui

import (
	"net/http"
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
	MayChoose             bool
}

func (u *UI) channelSkills(v *visit) (any, error) {
	channel, err := u.Settings.Channel(v.Context(), v.Workspace.TeamID, v.PathValue("channel"))
	if err != nil {
		return nil, err
	}
	all, err := u.Settings.Skills(v.Context(), channel.TeamID)
	if err != nil {
		return nil, err
	}
	out := channelSkillsCard{Tools: v.channelBase() + "/tools", Library: v.skillsOf(""), MayChoose: v.MayChooseTools(channel)}
	if !v.isDirect() && (v.Session.Admin || v.Session.Single) {
		out.New = v.skillsOf(channel.ChannelID) + "/new"
	}
	for _, k := range all {
		one := skillChoice{Skill: k, Path: v.skillPath(k), Chosen: slices.Contains(k.ChosenBy, channel.ChannelID)}
		if one.Checked = one.Chosen; v.Problem != "" && v.PostForm.Has("was_"+k.ID) {
			one.Checked = v.PostFormValue(k.ID) == "true"
		}
		switch {
		case k.ChannelID == channel.ChannelID:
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
	channel, err := u.Settings.Channel(v.Context(), v.Workspace.TeamID, v.PathValue("channel"))
	if err != nil {
		return err
	}
	if !v.MayChooseTools(channel) {
		return &refusal{http.StatusForbidden, "This channel is shared beyond the workspace. Only an administrator chooses its skills."}
	}
	changed := map[string]bool{}
	for field := range v.PostForm {
		id, shown := strings.CutPrefix(field, "was_")
		if now := v.PostFormValue(id); shown && now != v.PostFormValue(field) {
			changed[id] = now == "true"
		}
	}
	saved, err := u.Settings.ChooseSkills(v.Context(), v.Actor(), channel.TeamID, channel.ChannelID, func(chosen []string) ([]string, error) {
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
	return v.done(v.channelTab("tools"), savedOr(saved))
}
