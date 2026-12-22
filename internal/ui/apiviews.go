package ui

import (
	"encoding/json"

	"lumi/internal/settings"
)

type workspaceView struct {
	TeamID            string    `json:"teamId"`
	TeamName          string    `json:"teamName"`
	BotUserID         string    `json:"botUserId"`
	BotID             string    `json:"botId"`
	Scopes            string    `json:"scopes"`
	InstalledBy       string    `json:"installedBy"`
	InstalledAt       int64     `json:"installedAt"`
	TrustedBotSenders []botView `json:"trustedBotSenders"`
}

type botView struct {
	BotID       string   `json:"botId"`
	ChannelIDs  []string `json:"channelIds"`
	AllChannels bool     `json:"allChannels,omitempty"`
}

func (u *UI) viewWorkspace(c *call, w settings.Workspace) (workspaceView, error) {
	bots, err := u.Settings.TrustedBots(c.Context(), w.TeamID)
	out := workspaceView{w.TeamID, w.Name, w.BotUserID, w.BotID, w.Scopes, w.InstalledBy, w.InstalledAt.UnixMilli(), make([]botView, 0, len(bots))}
	for _, b := range bots {
		out.TrustedBotSenders = append(out.TrustedBotSenders, botView{b.BotID, b.Channels, b.Everywhere})
	}
	return out, err
}

type channelView struct {
	TeamID    string `json:"teamId"`
	ChannelID string `json:"channelId"`
	Name      string `json:"name"`
	IsPrivate bool   `json:"isPrivate"`
	Enabled   bool   `json:"enabled"`
	IsTest    bool   `json:"isTest"`
	IsShared  bool   `json:"isShared"`
	Waits     bool   `json:"waitsForAdministrator"`
}

func viewChannel(c settings.Channel) channelView {
	return channelView{c.TeamID, c.ChannelID, c.Name, c.Private, c.Enabled, c.Test, c.Shared, c.Waits()}
}

type connectionView struct {
	ID            string          `json:"id"`
	TeamID        string          `json:"teamId"`
	Kind          string          `json:"kind"`
	Label         string          `json:"label"`
	Note          string          `json:"note"`
	Settings      json.RawMessage `json:"settings"`
	HasCredential bool            `json:"hasCredential"`
	Status        string          `json:"status"`
	Ready         bool            `json:"ready"`
	Detail        *string         `json:"detail"`
	Warning       *string         `json:"warning"`
	CheckedAt     *int64          `json:"checkedAt"`
	AssignedTo    []string        `json:"assignedTo"`
}

func orNull(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

func (u *UI) viewConnection(c settings.Connection) connectionView {
	out := connectionView{
		ID: c.ID, TeamID: c.TeamID, Kind: c.Kind, Label: c.Label, Note: c.Note, Settings: c.Settings, HasCredential: c.HasCredential(),
		Status: map[bool]string{true: "enabled", false: "disabled"}[c.Enabled], Warning: orNull(c.Warning), AssignedTo: c.Channels,
	}
	out.Ready, out.Detail = u.ready(c)
	if c.CheckedAt != nil {
		at := c.CheckedAt.UnixMilli()
		out.CheckedAt = &at
	}
	return out
}

func (u *UI) ready(c settings.Connection) (bool, *string) {
	s := u.stateOf(c)
	if s.Tone == "good" || c.Warning != "" && s.Tone == "warn" {
		return true, nil
	}
	if s.Detail != "" {
		return false, &s.Detail
	}
	return false, &s.Word
}

type modelView struct {
	Effective         string            `json:"effective"`
	Source            string            `json:"source"`
	Available         bool              `json:"available"`
	Channel           *string           `json:"channel"`
	Workspace         *string           `json:"workspace"`
	Deployment        string            `json:"deployment"`
	ChannelEffort     *string           `json:"channelEffort"`
	WorkspaceEffort   *string           `json:"workspaceEffort"`
	ChannelCoding     *string           `json:"channelCoding"`
	WorkspaceCoding   *string           `json:"workspaceCoding"`
	ChannelPlanning   *string           `json:"channelPlanning"`
	WorkspacePlanning *string           `json:"workspacePlanning"`
	Keys              []string          `json:"keys"`
	Labels            map[string]string `json:"labels"`
}

func (u *UI) viewModel(w settings.Defaults, c *settings.Defaults) modelView {
	out := modelView{
		Source: "deployment", Deployment: u.Models.Model("").Key, Labels: map[string]string{},
		Workspace: orNull(w.Model), WorkspaceEffort: orNull(w.Effort), WorkspaceCoding: orNull(w.CodingModel), WorkspacePlanning: orNull(w.PlanningModel),
	}
	chosen := w.Model
	if chosen != "" {
		out.Source = "workspace"
	}
	if c != nil {
		out.Channel, out.ChannelEffort, out.ChannelCoding, out.ChannelPlanning = orNull(c.Model), orNull(c.Effort), orNull(c.CodingModel), orNull(c.PlanningModel)
		if c.Model != "" {
			chosen, out.Source = c.Model, "channel"
		}
	}
	out.Effective, out.Available = u.Models.Model(chosen).Key, chosen == "" || u.offers(chosen)
	for _, m := range u.Models.All() {
		out.Keys = append(out.Keys, m.Key)
		out.Labels[m.Key] = m.Name()
	}
	return out
}

type promptView struct {
	Fingerprint string  `json:"fingerprint,omitempty"`
	Channel     *string `json:"channel"`
	Workspace   *string `json:"workspace"`
	MaxChars    int     `json:"maxChars"`
}

func viewPrompt(workspace string, channel *string) promptView {
	return promptView{Channel: channel, Workspace: orNull(workspace), MaxChars: settings.LongestText}
}

type assignedView struct {
	Kind       string  `json:"kind"`
	InstanceID string  `json:"instanceId"`
	Label      string  `json:"label"`
	Ready      bool    `json:"ready"`
	Detail     *string `json:"detail"`
}

type channelSettingsView struct {
	TeamID      string         `json:"teamId"`
	ChannelID   string         `json:"channelId"`
	Fingerprint string         `json:"fingerprint"`
	Model       modelView      `json:"model"`
	Prompt      promptView     `json:"prompt"`
	AutoReplies bool           `json:"autoReplies"`
	NewThreads  bool           `json:"newThreads"`
	Tools       []assignedView `json:"tools"`
}

func (u *UI) viewChannelSettings(c *call) (channelSettingsView, error) {
	team, channel := c.Workspace.TeamID, c.PathValue("channel")
	now, err := u.Settings.Choices(c.Context(), team, channel)
	if err != nil {
		return channelSettingsView{}, err
	}
	used, err := u.Settings.Assigned(c.Context(), team, channel)
	if err != nil {
		return channelSettingsView{}, err
	}
	out := channelSettingsView{
		TeamID: team, ChannelID: channel, Fingerprint: now.Fingerprint(), Model: u.viewModel(c.Workspace.Defaults, &now.Defaults),
		Prompt: viewPrompt(c.Workspace.Instructions, orNull(now.Instructions)), AutoReplies: now.AutoReplies, NewThreads: now.NewThreads, Tools: []assignedView{},
	}
	for _, one := range used {
		ready, detail := u.ready(one)
		out.Tools = append(out.Tools, assignedView{one.Kind, one.ID, one.Label, ready, detail})
	}
	return out, nil
}

type changeView struct {
	ID     int64           `json:"id"`
	At     int64           `json:"at"`
	Actor  string          `json:"actor"`
	Action string          `json:"action"`
	Target string          `json:"target"`
	Detail json.RawMessage `json:"detail"`
}
