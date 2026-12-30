package ui

import (
	"cmp"
	"net/http"
	"slices"
	"strings"

	"lumi/internal/settings"
)

func (u *UI) addChannel() {
	const channel = "/workspaces/{team}/channels/{channel}"
	u.link(ofChannel, member, "Settings", channel+"/settings", "")
	u.link(ofChannel, member, "Tools", channel+"/tools", "")
	u.on("GET "+channel+"/settings", member, u.channelSettings)
	u.on("POST "+channel+"/settings", member, u.saveChannelSettings)
	u.on("GET "+channel+"/tools", member, u.channelTools)
	u.on("POST "+channel+"/tools", member, u.saveChannelTools)
	u.on("POST "+channel+"/test", member, u.markTest)
	u.on("POST "+channel+"/trusted-bots", member, u.trustChannelBot)
	u.on("POST "+channel+"/trusted-bots/{id}/delete", member, u.distrustChannelBot)
	u.on("POST "+channel+"/delete", admin, u.resetChannel)
}

func (v *visit) inChannel() []string {
	return append(inWorkspace(v.Workspace.TeamID), "{channel}", v.PathValue("channel"))
}

func (v *visit) channelBase() string { return v.base() + "/channels/" + v.PathValue("channel") }

type channelPage struct {
	settings.Channel
	Tab         string
	Inside      bool
	ReadBack    string
	Fingerprint string
	Stored      string
	Draft       choices
	Choices     []toolChoice
	Servers     *channelServers
	Triggers    []triggerRow
	Locked      string
	Bots        channelBots
}

func (u *UI) showChannel(v *visit, tab string, fill func(*channelPage) error) error {
	team, id := v.Workspace.TeamID, v.PathValue("channel")
	chosen, err := u.Settings.Choices(v.Context(), team, id)
	if err != nil {
		return err
	}
	channel, err := u.Settings.Channel(v.Context(), team, id)
	if err != nil {
		return err
	}
	connections, err := u.Settings.Assigned(v.Context(), team, id)
	if err != nil {
		return err
	}
	data := channelPage{Channel: channel, Tab: tab, Inside: true, Fingerprint: chosen.Fingerprint(), Stored: chosen.Instructions}
	if channel.Enabled {
		list := u.directory.channels(v.Context(), team, []string{id})
		found, there := list.find(id)
		data.Inside = there || !list.Known()
		data.Name = cmp.Or(found.Name, channel.Name)
	}
	data.Draft = u.choices(v, chosen, v.Workspace.Defaults, "Workspace default: ")
	data.ReadBack = u.readBack(data, chosen.Instructions != "", len(connections))
	if err := fill(&data); err != nil {
		return err
	}
	status := &state{"good", "On", ""}
	switch {
	case !channel.Enabled:
		status = &state{"idle", "Off", ""}
	case !data.Inside:
		status = &state{"bad", "Not in the channel", ""}
	case channel.Waits():
		status = &state{"warn", "Waits for an administrator", ""}
	}
	return v.show("channel-"+tab, page{
		Title: "#" + cmp.Or(data.Name, id), Sub: data.ReadBack, State: status, Data: data,
		Back: &link{Title: "Channels", Path: v.base() + "/channels"}, Tabs: v.links(ofChannel, v.inChannel()...),
	})
}

func (u *UI) readBack(c channelPage, own bool, tools int) string {
	when, with := settings.AnswersTo(c.AutoReplies, c.NewThreads), "no tools"
	if tools > 0 {
		with = count(tools, "tool")
	}
	switch {
	case !c.Enabled:
		return "The assistant stays quiet while the channel is off. Turned on, it answers " + when + " with " + with + "."
	case !c.Inside:
		return "The assistant is not in this channel and answers nothing. Invite it again with /invite."
	case c.Waits():
		return "The assistant answers nobody here until an administrator confirms the shared channel."
	}
	instructions := ""
	if own {
		instructions = ", and follows this channel's own instructions"
	} else if c.WorkspaceInstructions != "" {
		instructions = ", and follows the workspace instructions"
	}
	return "The assistant answers " + when + " here. It uses " + with + " and " + u.Models.Model(c.Model).Name() + instructions + "."
}

func (u *UI) channelSettings(v *visit) error {
	if v.isDirect() {
		return u.direct(v)
	}
	return u.showChannel(v, "settings", func(p *channelPage) (err error) {
		p.Bots, err = u.channelBots(v, p.TeamID, p.ChannelID)
		return err
	})
}

func (u *UI) saveChannelSettings(v *visit) error {
	saved, err := u.Settings.SaveChoices(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), v.PostFormValue("fingerprint"), func(c *settings.Choices) {
		v.readDefaults(&c.Defaults)
		if !v.isDirect() {
			c.AutoReplies = v.PostFormValue("auto_replies") == "true"
			c.NewThreads = v.PostFormValue("new_threads") == "true"
		}
	})
	if err != nil {
		return v.again(err, u.channelSettings)
	}
	return v.done(v.channelTab("settings"), savedOr(saved))
}

func savedOr(changed bool) string {
	if changed {
		return "Saved. New answers use it."
	}
	return "Nothing was changed."
}

type toolChoice struct {
	settings.Kind
	Stored, Selected string
	Options          []settings.Connection
	Problem          string
}

func (v *visit) MayChooseTools(c settings.Channel) bool { return v.Session.Admin || !c.Shared }

func (u *UI) channelTools(v *visit) error {
	if v.isDirect() {
		return u.direct(v)
	}
	return u.showChannel(v, "tools", func(p *channelPage) error { return u.fillTools(v, p) })
}

func (u *UI) fillTools(v *visit, p *channelPage) error {
	servers, err := u.channelServersNow(v, p.ChannelID)
	if err != nil {
		return err
	}
	all, err := u.Settings.Connections(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	p.Choices = u.toolChoices(v, all, p.ChannelID)
	p.Servers, err = u.channelServers(v, servers, all, p.ChannelID)
	return err
}

func (u *UI) troubleOf(c settings.Connection) string {
	if s := u.stateOf(c); s.Tone == "bad" || s.Tone == "idle" {
		return cmp.Or(s.Detail, "the connection is turned off")
	}
	return ""
}

func (u *UI) toolChoices(v *visit, all []settings.Connection, channel string) []toolChoice {
	var out []toolChoice
	for _, kind := range u.kinds(all) {
		if kind.Name == settings.Remote {
			continue
		}
		one := toolChoice{Kind: kind}
		for _, c := range all {
			used := slices.Contains(c.Channels, channel)
			if c.Kind != kind.Name || !used && !c.Enabled {
				continue
			}
			one.Options = append(one.Options, c)
			if used {
				one.Stored = c.ID
				one.Problem = u.troubleOf(c)
			}
		}
		one.Selected = one.Stored
		if v.Problem != "" && v.PostForm.Has("was_"+kind.Name) {
			one.Selected = v.PostFormValue("kind_" + kind.Name)
		}
		if len(one.Options) > 0 {
			out = append(out, one)
		}
	}
	return out
}

func (u *UI) saveChannelTools(v *visit) error {
	channel, err := u.Settings.Channel(v.Context(), v.Workspace.TeamID, v.PathValue("channel"))
	if err != nil {
		return err
	}
	if !v.MayChooseTools(channel) {
		return &refusal{http.StatusForbidden, "This channel is shared beyond the workspace. Only an administrator changes its tools."}
	}
	changed := map[string]string{}
	for field := range v.PostForm {
		kind, shown := strings.CutPrefix(field, "was_")
		if now := v.PostFormValue("kind_" + kind); shown && now != v.PostFormValue(field) {
			changed[kind] = now
		}
	}
	saved, err := u.Settings.Assign(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), changed)
	if err != nil {
		return v.again(err, u.channelTools)
	}
	return v.done(v.channelTab("tools"), savedOr(saved))
}

func (u *UI) markTest(v *visit) error {
	test := v.PostFormValue("test") == "true"
	if err := u.Settings.MarkTest(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), test); err != nil {
		return err
	}
	return v.done(v.channelBase()+"/settings", map[bool]string{true: "Marked as a test channel.", false: "No longer a test channel."}[test])
}

func (u *UI) resetChannel(v *visit) error {
	if err := u.Settings.ResetChannel(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel")); err != nil {
		return err
	}
	return v.done(v.base()+"/channels", "Channel reset.")
}
