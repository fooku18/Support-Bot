package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/settings"
)

func (u *UI) addServers() {
	const server = "/workspaces/{team}/tools/{id}"
	const servers = "/workspaces/{team}/channels/{channel}/servers"
	u.on("POST "+server+"/permissions", admin, u.savePermissions)
	u.on("POST "+server+"/when-to-use", admin, u.saveHints)
	u.on("POST "+server+"/new-channels", admin, u.saveNewChannels)
	u.on("POST "+server+"/channel-members", admin, u.saveChannelMembers)
	u.on("POST "+server+"/limit", admin, u.saveLimit)
	u.on("POST "+servers, member, u.saveChannelServers)
	u.on("POST "+servers+"/{id}/limit", admin, u.saveChannelLimit)
}

var reasons = map[string]string{
	"credential_echo":         "it repeats the stored credential",
	"invalid_name":            "its name has other characters than letters, digits, dots, underscores and hyphens",
	"duplicate":               "the server lists it twice",
	"invalid_schema":          "its inputs are not described as an object",
	"schema_too_large":        "the description of its inputs is larger than 16 KB",
	"requires_task_execution": "it only runs as a task",
	"destructive":             "the server marks it as destructive",
	"mutating":                "the server marks it as not read-only",
	"requires_confirmed":      "it needs the argument “confirmed”, which only a person may give",
}

func classOf(t settings.ServerTool, custom bool) string {
	switch {
	case !t.Listed:
		return "Gone · the server does not list it any more"
	case t.Class == settings.Blocked:
		return "Blocked · " + reasons[t.Reason]
	case t.Class == settings.NameBlocked && custom:
		return "Blocked by name · allow only if this server itself refuses writes for this tool. The assistant cannot check this"
	case t.Class == settings.NameBlocked:
		return "Blocked by name"
	case custom && t.Allowed != "" && t.Allowed != t.Hash:
		return "Changed · not offered until you save it again"
	case t.Class == settings.ReadOnly:
		return "Read-only"
	}
	return "Unannotated · make sure the token is read-only"
}

type mode struct {
	Name, Title, Help string
	Chosen            bool
	Tools             []modeTool
}

type modeTool struct {
	Name, Class          string
	Selectable, Selected bool
}

type hint struct {
	Tool, Text, Stored string
	Offered            bool
}

type limit struct {
	Path, Server, Tool, Most, Used, Badge string
}

type serverPage struct {
	settings.Server
	Seen   string
	News   []string
	Modes  []mode
	Hints  []hint
	Limits []limit
}

func modesOf(s settings.Server) []mode {
	auto := mode{Name: "auto", Title: "Auto", Help: "Auto trusts the server’s read-only annotations, including for new tools. Use a read-only token. Uncheck a tool to deny it.", Chosen: s.Auto}
	custom := mode{Name: "custom", Title: "Custom", Help: "Select the exact tools this server may offer. New tools start off.", Chosen: !s.Auto}
	for _, t := range s.Tools {
		readOnly, allowed := t.Class == settings.ReadOnly, t.Class != settings.Blocked
		if t.Listed || t.Denied {
			auto.Tools = append(auto.Tools, modeTool{t.Name, classOf(t, false), readOnly, readOnly && !t.Denied})
		}
		if t.Listed || t.Allowed != "" {
			custom.Tools = append(custom.Tools, modeTool{t.Name, classOf(t, true), allowed, allowed && t.Allowed != ""})
		}
	}
	return []mode{auto, custom}
}

func (u *UI) serverPage(v *visit, c settings.Connection) (*serverPage, error) {
	if c.Kind != settings.Remote {
		return nil, nil
	}
	s, err := u.Settings.Server(v.Context(), c)
	if err != nil {
		return nil, err
	}
	out := &serverPage{Server: s, News: s.News(), Modes: modesOf(s)}
	seen := map[string]string{}
	for _, t := range s.Tools {
		seen[t.Name] = s.Shown(t)
		if offered := s.Offers(t); offered || t.Hint != "" {
			out.Hints = append(out.Hints, hint{t.Name, v.Typed("hint_"+t.Name, t.Hint), t.Hint, offered})
		}
	}
	raw, err := json.Marshal(seen)
	if err != nil {
		return nil, err
	}
	out.Seen = string(raw)
	out.Limits, err = u.limits(v, c, s, "", v.base()+"/tools/"+c.ID+"/limit")
	return out, err
}

func (u *UI) limits(v *visit, c settings.Connection, s settings.Server, channel, path string) ([]limit, error) {
	stored, err := u.Settings.Limits(v.Context(), c.ID, channel)
	if err != nil {
		return nil, err
	}
	known := map[string]settings.Limit{}
	for _, l := range stored {
		known[l.Tool] = l
	}
	for _, t := range s.Tools {
		if _, there := known[t.Name]; !there && s.Offers(t) {
			known[t.Name] = settings.Limit{Tool: t.Name}
		}
	}
	out := make([]limit, 0, len(known))
	for _, l := range known {
		one := limit{Path: path, Server: c.Label, Tool: l.Tool, Used: count(l.Calls, "call") + " today, no limit"}
		if l.Most != nil {
			one.Most, one.Used = strconv.Itoa(*l.Most), fmt.Sprintf("%d of %s today", l.Calls, count(*l.Most, "call"))
			if l.Reached() {
				one.Badge = map[bool]string{true: "Blocked", false: "Used up"}[*l.Most == 0]
			}
		}
		if v.URL.Path == path && v.PostFormValue("tool") == l.Tool {
			one.Most = v.Typed("calls", one.Most)
		}
		out = append(out, one)
	}
	slices.SortFunc(out, func(a, b limit) int { return strings.Compare(a.Tool, b.Tool) })
	return out, nil
}

func (u *UI) states(ctx context.Context, all []settings.Connection) (func(settings.Connection) state, error) {
	var remote []string
	for _, c := range all {
		if c.Kind == settings.Remote {
			remote = append(remote, c.ID)
		}
	}
	if len(remote) == 0 {
		return u.stateOf, nil
	}
	servers, err := u.Settings.Servers(ctx, remote...)
	return func(c settings.Connection) state {
		s := u.stateOf(c)
		if news := servers[c.ID].News(); s.Tone == "good" && len(news) > 0 {
			return state{"warn", count(len(news), "tool change") + " to review", strings.Join(news[:min(3, len(news))], "; ")}
		}
		return s
	}, err
}

func (v *visit) toServer(notice string) error {
	return v.done(v.base()+"/tools/"+v.PathValue("id"), notice)
}

func (u *UI) savePermissions(v *visit) error {
	p := settings.Permissions{Auto: v.PostFormValue("mode") == "auto", Seen: map[string]string{}}
	if json.Unmarshal([]byte(v.PostFormValue("seen")), &p.Seen) != nil {
		return bad("The form could not be read.")
	}
	mode := map[bool]string{true: "auto_", false: "custom_"}[p.Auto]
	for name := range p.Seen {
		if v.PostForm.Has(mode + name) {
			p.Picked = append(p.Picked, name)
		}
	}
	if err := u.Settings.SavePermissions(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id"), p); err != nil {
		return v.again(err, u.connection)
	}
	return v.toServer("Tool permissions saved.")
}

func (u *UI) saveHints(v *visit) error {
	changed := map[string]string{}
	for field, given := range v.PostForm {
		if tool, is := strings.CutPrefix(field, "hint_"); is && given[0] != v.PostFormValue("was_"+tool) {
			changed[tool] = given[0]
		}
	}
	if err := u.Settings.SaveHints(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id"), changed); err != nil {
		return v.again(err, u.connection)
	}
	return v.toServer("When to use saved.")
}

func (u *UI) saveNewChannels(v *visit) error {
	if err := u.Settings.GiveToNewChannels(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id"), v.PostFormValue("on") == "true"); err != nil {
		return v.again(err, u.connection)
	}
	return v.toServer("New channels setting saved.")
}

func (u *UI) saveChannelMembers(v *visit) error {
	if err := u.Settings.OpenToMembers(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id"), v.PostFormValue("on") == "true"); err != nil {
		return v.again(err, u.connection)
	}
	return v.toServer("Channel members setting saved.")
}

func mostCalls(text string) *int {
	if text = strings.TrimSpace(text); text == "" {
		return nil
	}
	n, err := strconv.Atoi(text)
	if err != nil {
		n = -1
	}
	return &n
}

func (u *UI) setLimit(v *visit, channel string) (string, error) {
	tool, most := v.PostFormValue("tool"), mostCalls(v.PostFormValue("calls"))
	if err := u.Settings.SetLimit(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id"), channel, tool, most); err != nil {
		return "", err
	}
	if most == nil {
		return "Daily limit of " + tool + " removed.", nil
	}
	return fmt.Sprintf("Daily limit of %s set to %d.", tool, *most), nil
}

func (u *UI) saveLimit(v *visit) error {
	notice, err := u.setLimit(v, "")
	if err != nil {
		return v.again(err, u.connection)
	}
	return v.toServer(notice)
}

func (u *UI) saveChannelLimit(v *visit) error {
	notice, err := u.setLimit(v, v.PathValue("channel"))
	if err != nil {
		return v.again(err, u.channelTools)
	}
	return v.done(v.channelBase()+"/tools", notice)
}

type channelServers struct {
	Fingerprint string
	Open        []string
	MayChoose   bool
	Locked      string
	Servers     []serverChoice
	Limits      []limit
}

type serverChoice struct {
	settings.Connection
	Open, Checked bool
	Problem       string
}

func (u *UI) channelServersNow(v *visit, channel string) (out channelServers, err error) {
	if v.Session.Admin {
		_, out.Fingerprint, err = u.Settings.ServersOf(v.Context(), v.Workspace.TeamID, channel)
	} else {
		out.Open, out.Fingerprint, err = u.Settings.OpenServersOf(v.Context(), v.Workspace.TeamID, channel)
	}
	return out, err
}

func (u *UI) channelServers(v *visit, out channelServers, all []settings.Connection, channel string) (*channelServers, error) {
	typed := v.Problem != "" && v.status != http.StatusConflict && v.PostForm.Has("fingerprint")
	if typed {
		out.Fingerprint = v.PostFormValue("fingerprint")
	}
	for _, c := range all {
		used := slices.Contains(c.Channels, channel)
		if c.Kind != settings.Remote || !used && !c.Enabled {
			continue
		}
		one := serverChoice{c, v.Session.Admin || slices.Contains(out.Open, c.ID), used, u.troubleOf(c)}
		if typed && one.Open {
			one.Checked = slices.Contains(v.PostForm["server"], c.ID)
		}
		out.Servers = append(out.Servers, one)
		out.MayChoose = out.MayChoose || one.Open
		if !used {
			continue
		}
		s, err := u.Settings.Server(v.Context(), c)
		if err != nil {
			return nil, err
		}
		limits, err := u.limits(v, c, s, channel, v.channelBase()+"/servers/"+c.ID+"/limit")
		if err != nil {
			return nil, err
		}
		out.Limits = append(out.Limits, limits...)
	}
	if len(out.Servers) == 0 {
		return nil, nil
	}
	if out.MayChoose && !typed {
		var err error
		if out.Locked, err = lockedBy(v.mustBeFullMember(channel, "MCP servers")); err != nil {
			return nil, err
		}
		out.MayChoose = out.Locked == ""
	}
	return &out, nil
}

func (u *UI) saveChannelServers(v *visit) error {
	channel, save := v.PathValue("channel"), u.Settings.AssignOpenServers
	if v.Session.Admin {
		save = u.Settings.AssignServers
	}
	err := v.mustBeFullMember(channel, "MCP servers")
	if err == nil {
		err = save(v.Context(), v.Actor(), v.Workspace.TeamID, channel, v.PostFormValue("fingerprint"), v.PostForm["server"])
	}
	if err != nil {
		return v.again(err, u.channelTools)
	}
	return v.done(v.channelBase()+"/tools", savedOr(true))
}
