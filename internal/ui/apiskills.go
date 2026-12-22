package ui

import (
	"net/http"
	"slices"

	"lumi/internal/settings"
)

func (u *UI) addSkillsAPI() {
	const skills, channel = "/api/installations/{team}/skills", "/api/installations/{team}/channels/{channel}/skills"
	u.api("GET "+skills, u.apiSkills)
	u.api("POST "+skills, u.apiAddSkill)
	u.api("GET "+skills+"/{id}", u.apiSkill)
	u.api("PATCH "+skills+"/{id}", u.apiSaveSkill)
	u.api("DELETE "+skills+"/{id}", u.apiDeleteSkill)
	u.api("GET "+channel, u.apiChannelSkills)
	u.api("PUT "+channel, u.apiChooseSkills)
}

type skillView struct {
	ID           string  `json:"id"`
	TeamID       string  `json:"teamId"`
	ChannelID    *string `json:"channelId"`
	Slug         string  `json:"slug"`
	Description  string  `json:"description"`
	Instructions string  `json:"instructions"`
	Scope        string  `json:"scope"`
	Enabled      bool    `json:"enabled"`
	Revision     int     `json:"revision"`
	UpdatedAt    int64   `json:"updatedAt"`
}

const (
	allChannels      = "all_channels"
	selectedChannels = "selected_channels"
)

func viewSkill(k settings.Skill) skillView {
	return skillView{k.ID, k.TeamID, orNull(k.ChannelID), k.Slug, k.Description, k.Instructions,
		map[bool]string{true: allChannels, false: selectedChannels}[k.Everywhere], k.Enabled, k.Revision, k.UpdatedAt.UnixMilli()}
}

func (u *UI) apiSkills(c *call) (any, error) {
	all, err := u.Settings.Skills(c.Context(), c.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	out := make([]skillView, 0, len(all))
	for _, k := range all {
		out = append(out, viewSkill(k))
	}
	return map[string]any{"skills": out}, nil
}

func (u *UI) apiSkill(c *call) (any, error) {
	k, err := u.Settings.Skill(c.Context(), c.Workspace.TeamID, c.PathValue("id"))
	return map[string]any{"skill": viewSkill(k)}, err
}

type skillInput struct {
	Slug, Description, Instructions, Scope *string
	Enabled                                *bool
}

func (in skillInput) check() error {
	if in.Scope != nil && *in.Scope != allChannels && *in.Scope != selectedChannels {
		return bad("scope must be " + allChannels + " or " + selectedChannels + ".")
	}
	return nil
}

func (in skillInput) into(d *settings.SkillDraft) {
	for to, given := range map[*string]*string{&d.Slug: in.Slug, &d.Description: in.Description, &d.Instructions: in.Instructions} {
		if given != nil {
			*to = *given
		}
	}
	if in.Scope != nil {
		d.Everywhere = *in.Scope == allChannels
	}
	if in.Enabled != nil {
		d.Enabled = *in.Enabled
	}
}

func (u *UI) apiAddSkill(c *call) (any, error) {
	in, err := body[struct {
		skillInput
		ChannelID string
	}](c)
	if err == nil {
		err = in.check()
	}
	if err != nil {
		return nil, err
	}
	draft := settings.SkillDraft{Enabled: true}
	in.into(&draft)
	k, err := u.Settings.AddSkill(c.Context(), c.Actor, c.Workspace.TeamID, in.ChannelID, draft)
	if err != nil {
		return nil, err
	}
	c.status = http.StatusCreated
	return map[string]any{"skill": viewSkill(k)}, nil
}

var errRevision = bad("Set expectedRevision to the revision of the skill as you read it.")

func (u *UI) apiSaveSkill(c *call) (any, error) {
	in, err := body[struct {
		skillInput
		ExpectedRevision int
	}](c)
	if err == nil {
		err = in.check()
	}
	if err == nil && in.ExpectedRevision < 1 {
		err = errRevision
	}
	if err != nil {
		return nil, err
	}
	if _, err := u.Settings.SaveSkill(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("id"), in.ExpectedRevision, in.into); err != nil {
		return nil, err
	}
	return u.apiSkill(c)
}

func (u *UI) apiDeleteSkill(c *call) (any, error) {
	in, err := body[struct{ ExpectedRevision int }](c)
	if err == nil && in.ExpectedRevision < 1 {
		err = errRevision
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, u.Settings.DeleteSkill(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("id"), in.ExpectedRevision)
}

type skillLabel struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	Description string `json:"description"`
	Enabled     bool   `json:"enabled"`
}

type channelSkillsView struct {
	Fingerprint string       `json:"fingerprint"`
	SkillIDs    []string     `json:"skillIds"`
	Inherited   []skillLabel `json:"inherited"`
	Owned       []skillLabel `json:"owned"`
	Selectable  []skillLabel `json:"selectable"`
	Changed     *bool        `json:"changed,omitempty"`
}

func (u *UI) viewChannelSkills(c *call) (channelSkillsView, error) {
	channel := c.PathValue("channel")
	if _, err := u.Settings.Choices(c.Context(), c.Workspace.TeamID, channel); err != nil {
		return channelSkillsView{}, err
	}
	all, err := u.Settings.Skills(c.Context(), c.Workspace.TeamID)
	chosen := settings.Chosen(all, channel)
	out := channelSkillsView{Fingerprint: settings.ChoiceFingerprint(chosen), SkillIDs: chosen, Inherited: []skillLabel{}, Owned: []skillLabel{}, Selectable: []skillLabel{}}
	for _, k := range all {
		label := skillLabel{k.ID, k.Slug, k.Description, k.Enabled}
		switch {
		case k.ChannelID == channel:
			out.Owned = append(out.Owned, label)
		case k.Everywhere && k.Enabled:
			out.Inherited = append(out.Inherited, label)
		case k.Selectable() && (k.Enabled || slices.Contains(chosen, k.ID)):
			out.Selectable = append(out.Selectable, label)
		}
	}
	return out, err
}

func (u *UI) apiChannelSkills(c *call) (any, error) { return u.viewChannelSkills(c) }

func (u *UI) apiChooseSkills(c *call) (any, error) {
	in, err := body[struct {
		SkillIDs    []string
		Fingerprint string
	}](c)
	if err == nil && in.SkillIDs == nil {
		err = bad("Set skillIds to the IDs of all skills this channel chooses.")
	}
	if err != nil {
		return nil, err
	}
	changed, err := u.Settings.ChooseSkills(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("channel"), func(chosen []string) ([]string, error) {
		if in.Fingerprint != settings.ChoiceFingerprint(chosen) {
			return nil, &settings.Conflict{Text: "The skills of this channel changed in the meantime. Read them again before you save."}
		}
		return in.SkillIDs, nil
	})
	if err != nil {
		return nil, err
	}
	out, err := u.viewChannelSkills(c)
	out.Changed = &changed
	return out, err
}
