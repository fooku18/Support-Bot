package ui

import (
	"slices"
	"strings"

	"lumi/internal/settings"
)

const directPage = "/workspaces/{team}/direct-messages"

func (u *UI) addDirect() {
	u.link(ofWorkspace, admin, settings.DirectName, directPage, "direct")
	u.on("GET "+directPage, admin, u.direct)
	u.addCard("direct", "budget", u.budget)
	u.addCard("direct", "channelskills", u.channelSkills)
}

var servesDirect = func() map[string]bool {
	out := map[string]bool{}
	for place, all := range map[string][]string{
		"/workspaces/{team}/channels/{channel}": {
			"POST ", "GET /settings", "POST /settings", "GET /tools", "POST /tools", "POST /tools/skills", "POST /servers", "POST /servers/{id}/limit", "POST /budget",
		},
		"/api/installations/{team}/channels/{channel}": {
			"PUT ", "GET /tools", "PUT /tools/{kind}", "DELETE /tools/{kind}", "PUT /model", "PUT /prompt", "GET /budget", "PUT /budget",
			"GET /mcp-servers", "PUT /mcp-servers", "GET /mcp-servers/{id}/limits", "PUT /mcp-servers/{id}/limits", "GET /skills", "PUT /skills",
		},
	} {
		for _, one := range all {
			method, rest, _ := strings.Cut(one, " ")
			out[method+" "+place+rest] = true
		}
	}
	return out
}()

func (v *visit) knowsChannel() bool {
	channel := v.PathValue("channel")
	if channel == settings.DirectID {
		return (v.isAPI() || v.Session.Admin) && servesDirect[v.Pattern]
	}
	return !settings.IsDirect(channel)
}

func (v *visit) isDirect() bool { return v.PathValue("channel") == settings.DirectID }

func (v *visit) channelTab(tab string) string { return tabOf(v.base(), v.PathValue("channel"), tab) }

func tabOf(base, channel, tab string) string {
	if channel == settings.DirectID {
		return base + "/direct-messages"
	}
	return base + "/channels/" + channel + "/" + tab
}

func (v *visit) users(known names, channels []string) []link {
	var out []link
	for _, id := range channels {
		one := link{Title: known.of(id), Path: tabOf(v.base(), id, "tools")}
		if id == settings.DirectID && !v.Session.Admin {
			one.Path = ""
		}
		out = append(out, one)
	}
	return out
}

type directData struct {
	channelPage
	Missing []string
}

func (u *UI) direct(v *visit) error {
	if v.Problem == "" && v.Pattern != "GET "+directPage {
		return v.redirect(v.channelTab(""))
	}
	v.SetPathValue("channel", settings.DirectID)
	team := v.Workspace.TeamID
	chosen, err := u.Settings.Choices(v.Context(), team, settings.DirectID)
	if err != nil {
		return err
	}
	channel, err := u.Settings.Channel(v.Context(), team, settings.DirectID)
	if err != nil {
		return err
	}
	data := directData{channelPage: channelPage{Channel: channel, Fingerprint: chosen.Fingerprint(), Stored: chosen.Instructions}}
	data.Draft = u.choices(v, chosen, v.Workspace.Defaults, "Workspace default: ")
	data.Draft.Models = data.Draft.Models[:1]
	if err := u.fillTools(v, &data.channelPage); err != nil {
		return err
	}
	now := u.withScopes(v)
	for _, scope := range []string{"im:history", "im:read"} {
		if !now.Allows(scope) {
			data.Missing = append(data.Missing, scope)
		}
	}
	status := onOrOff(channel.Enabled)
	return v.show("direct", page{Title: settings.DirectName, Sub: "These settings apply to the direct messages of all users in this workspace.", State: &status, Data: data})
}

func usedIn(channels []string) string {
	others := slices.DeleteFunc(slices.Clone(channels), func(id string) bool { return id == settings.DirectID })
	switch {
	case len(others) == len(channels):
		return count(len(channels), "channel")
	case len(others) == 0:
		return "direct messages"
	}
	return count(len(others), "channel") + " and direct messages"
}

func (u *UI) turnDirect(v *visit, actor string, on bool) error {
	if on {
		return u.Settings.TurnOnDirect(v.Context(), actor, v.Workspace.TeamID)
	}
	return u.Settings.TurnOff(v.Context(), actor, v.Workspace.TeamID, settings.DirectID)
}

func (u *UI) turnedDirect(v *visit, on bool) error {
	if err := u.turnDirect(v, v.Actor(), on); err != nil {
		return v.again(err, u.direct)
	}
	return v.done(v.channelTab(""), map[bool]string{true: "Direct messages turned on.", false: "Direct messages turned off."}[on])
}
