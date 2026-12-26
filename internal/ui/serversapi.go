package ui

import (
	"encoding/json"
	"hash/crc32"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/settings"
)

func (u *UI) addServersAPI() {
	const team = "/api/installations/{team}"
	const channel = team + "/channels/{channel}"
	u.api("GET "+team+"/mcp-servers", u.apiServers)
	u.api("POST "+team+"/mcp-servers", u.apiAddServer)
	u.api("GET "+team+"/mcp-servers/{id}", u.apiServer)
	u.api("PATCH "+team+"/mcp-servers/{id}", u.apiChangeServer)
	u.api("DELETE "+team+"/mcp-servers/{id}", u.apiDeleteServer)
	u.api("GET "+channel+"/mcp-servers", u.apiChannelServers)
	u.api("PUT "+channel+"/mcp-servers", u.apiAssignServers)
	for _, place := range []string{team, channel} {
		u.api("GET "+place+"/mcp-servers/{id}/limits", u.apiLimits)
		u.api("PUT "+place+"/mcp-servers/{id}/limits", u.apiSetLimit)
	}
}

type allowedTool struct {
	Name       string `json:"name"`
	SchemaHash string `json:"schemaHash"`
}

type serverView struct {
	ID                string            `json:"id"`
	TeamID            string            `json:"teamId"`
	Slug              string            `json:"slug"`
	Label             string            `json:"label"`
	Endpoint          string            `json:"endpoint"`
	Mode              string            `json:"mode"`
	Allowed           []allowedTool     `json:"allowed"`
	Denied            []string          `json:"denied"`
	WhenToUse         map[string]string `json:"whenToUse"`
	GiveToNewChannels bool              `json:"giveToNewChannels"`
	MembersCanAssign  bool              `json:"membersCanAssign"`
	EndpointRevision  int64             `json:"endpointRevision"`
	ConfigRevision    int64             `json:"configRevision"`
}

type listedTool struct {
	Name           string         `json:"name"`
	Classification settings.Class `json:"classification"`
	Reason         *string        `json:"reason"`
	SchemaHash     string         `json:"schemaHash"`
}

type serverStatus struct {
	Ready     bool         `json:"ready"`
	Detail    *string      `json:"detail"`
	Inventory []listedTool `json:"inventory"`
}

type signingIn struct {
	Kind     string `json:"kind"`
	TokenURL string `json:"tokenUrl,omitempty"`
	ClientID string `json:"clientId,omitempty"`
}

type serverDetail struct {
	Server   serverView   `json:"server"`
	Auth     signingIn    `json:"auth"`
	Status   serverStatus `json:"status"`
	Channels []string     `json:"channels"`
}

func (u *UI) viewServer(c settings.Connection, s settings.Server) (serverDetail, error) {
	var stored struct{ Slug, Endpoint, TokenURL, ClientID string }
	if err := c.Read(&stored); err != nil {
		return serverDetail{}, err
	}
	out := serverDetail{
		Server: serverView{
			ID: c.ID, TeamID: c.TeamID, Slug: stored.Slug, Label: c.Label, Endpoint: stored.Endpoint, Mode: map[bool]string{true: "auto", false: "custom"}[s.Auto],
			Allowed: []allowedTool{}, Denied: []string{}, WhenToUse: map[string]string{}, GiveToNewChannels: s.NewChannels, MembersCanAssign: s.ForMembers,
			EndpointRevision: int64(crc32.ChecksumIEEE([]byte(c.ID + stored.Endpoint))), ConfigRevision: c.Revision(s),
		},
		Auth:     signingIn{"bearer", stored.TokenURL, stored.ClientID},
		Status:   serverStatus{Inventory: []listedTool{}},
		Channels: c.Channels,
	}
	if stored.TokenURL != "" {
		out.Auth.Kind = "client_credentials"
	}
	out.Status.Ready, out.Status.Detail = u.ready(c)
	for _, t := range s.Tools {
		if t.Allowed != "" {
			out.Server.Allowed = append(out.Server.Allowed, allowedTool{t.Name, t.Allowed})
		}
		if t.Denied {
			out.Server.Denied = append(out.Server.Denied, t.Name)
		}
		if t.Hint != "" {
			out.Server.WhenToUse[t.Name] = t.Hint
		}
		if t.Listed {
			out.Status.Inventory = append(out.Status.Inventory, listedTool{t.Name, t.Class, orNull(t.Reason), t.Hash})
		}
	}
	return out, nil
}

func (u *UI) server(c *call) (settings.Connection, settings.Server, error) {
	one, err := u.Settings.Connection(c.Context(), c.Workspace.TeamID, c.PathValue("id"))
	if err != nil {
		return one, settings.Server{}, err
	}
	if one.Kind != settings.Remote {
		return one, settings.Server{}, errMissing
	}
	s, err := u.Settings.Server(c.Context(), one)
	return one, s, err
}

func (u *UI) apiServers(c *call) (any, error) {
	all, err := u.Settings.Connections(c.Context(), c.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	out := []serverView{}
	for _, one := range all {
		if one.Kind != settings.Remote {
			continue
		}
		s, err := u.Settings.Server(c.Context(), one)
		if err != nil {
			return nil, err
		}
		view, err := u.viewServer(one, s)
		if err != nil {
			return nil, err
		}
		out = append(out, view.Server)
	}
	return map[string]any{"servers": out}, nil
}

func (u *UI) apiServer(c *call) (any, error) {
	one, s, err := u.server(c)
	if err != nil {
		return nil, err
	}
	return u.viewServer(one, s)
}

type serverFields struct {
	Slug, Label, Endpoint, Token, TokenURL, ClientID, ClientSecret *string
	GiveToNewChannels, MembersCanAssign                            *bool
}

func (in serverFields) edit() settings.ServerEdit {
	e := settings.ServerEdit{Connection: settings.Edit{Label: in.Label, Settings: map[string]any{}, Credential: settings.Credential{}}, NewChannels: in.GiveToNewChannels, ForMembers: in.MembersCanAssign}
	for name, given := range map[string]*string{"slug": in.Slug, "endpoint": in.Endpoint, "tokenUrl": in.TokenURL, "clientId": in.ClientID} {
		if given != nil {
			e.Connection.Settings[name] = *given
		}
	}
	for name, given := range map[string]*string{"token": in.Token, "clientSecret": in.ClientSecret} {
		if given != nil {
			e.Connection.Credential[name] = *given
		}
	}
	return e
}

func (u *UI) editServer(c *call, before int, e settings.ServerEdit) (any, error) {
	kind, known := u.kind(settings.Remote)
	if !known {
		return nil, errMissing
	}
	saved, err := u.Settings.EditServer(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("id"), kind, e)
	if err != nil {
		return nil, err
	}
	if saved.Version != before {
		if err := u.Toolbox.Check(c.Context(), saved); err != nil {
			c.Log.Warn("connection not checked", "connection", saved.ID, "kind", saved.Kind, "error", err)
		}
	}
	c.SetPathValue("id", saved.ID)
	now, s, err := u.server(c)
	if err != nil {
		return nil, err
	}
	view, err := u.viewServer(now, s)
	return map[string]any{"server": view.Server}, err
}

func (u *UI) apiAddServer(c *call) (any, error) {
	in, err := body[struct {
		serverFields
		AuthKind *string
	}](c)
	if err == nil && in.AuthKind != nil && *in.AuthKind != map[bool]string{true: "client_credentials", false: "bearer"}[in.ClientSecret != nil] {
		err = bad("authKind must be bearer, with a token, or client_credentials, with a clientSecret.")
	}
	if err != nil {
		return nil, err
	}
	c.status = http.StatusCreated
	return u.editServer(c, 0, in.edit())
}

func (u *UI) apiChangeServer(c *call) (any, error) {
	in, err := body[struct {
		serverFields
		Mode                                             *string
		Allowed                                          []allowedTool
		Denied                                           []string
		WhenToUse                                        map[string]string
		ExpectedConfigRevision, ExpectedEndpointRevision *int64
	}](c)
	if err != nil {
		return nil, err
	}
	one, s, err := u.server(c)
	if err != nil {
		return nil, err
	}
	now, err := u.viewServer(one, s)
	if err != nil {
		return nil, err
	}
	if in.ExpectedConfigRevision == nil || in.ExpectedEndpointRevision != nil && *in.ExpectedEndpointRevision != now.Server.EndpointRevision {
		return nil, settings.ErrOtherRevision
	}
	e := in.edit()
	e.Made, e.Hints = *in.ExpectedConfigRevision, in.WhenToUse
	if in.Mode != nil || in.Allowed != nil || in.Denied != nil {
		if e.Permissions, err = permissionsOf(s, in.Mode, in.Allowed, in.Denied); err != nil {
			return nil, err
		}
	}
	return u.editServer(c, one.Version, e)
}

func permissionsOf(s settings.Server, mode *string, allowed []allowedTool, denied []string) (*settings.Permissions, error) {
	if mode == nil || *mode != "auto" && *mode != "custom" {
		return nil, bad("Set mode to auto or custom together with allowed or denied.")
	}
	p := &settings.Permissions{Auto: *mode == "auto", Seen: map[string]string{}}
	if p.Auto && len(allowed) > 0 || !p.Auto && len(denied) > 0 {
		return nil, bad("allowed belongs to the mode custom, denied to the mode auto.")
	}
	for _, t := range s.Tools {
		p.Seen[t.Name] = s.Shown(t)
		if p.Auto && t.Class == settings.ReadOnly && !slices.Contains(denied, t.Name) {
			p.Picked = append(p.Picked, t.Name)
		}
	}
	for _, name := range denied {
		if t, known := s.Tool(name); !known || t.Class != settings.ReadOnly {
			return nil, bad("Auto does not offer " + strconv.Quote(name) + ", so it cannot be denied.")
		}
	}
	for _, one := range allowed {
		if t, known := s.Tool(one.Name); known && t.Hash != one.SchemaHash {
			return nil, &refusal{http.StatusConflict, "The schemaHash of " + strconv.Quote(one.Name) + " is not the one the server lists now. Look at the tool again before you allow it."}
		}
		p.Picked = append(p.Picked, one.Name)
	}
	return p, nil
}

func (u *UI) apiDeleteServer(c *call) (any, error) {
	in, err := body[struct{ ExpectedConfigRevision *int64 }](c)
	if err != nil {
		return nil, err
	}
	one, s, err := u.server(c)
	if err != nil {
		return nil, err
	}
	if in.ExpectedConfigRevision == nil || *in.ExpectedConfigRevision != one.Revision(s) {
		return nil, settings.ErrOtherRevision
	}
	return map[string]any{"ok": true}, u.Settings.DeleteConnection(c.Context(), c.Actor, c.Workspace.TeamID, one.ID)
}

func (u *UI) apiChannelServers(c *call) (any, error) {
	team, channel := c.Workspace.TeamID, c.PathValue("channel")
	if _, err := u.Settings.Choices(c.Context(), team, channel); err != nil {
		return nil, err
	}
	ids, fingerprint, err := u.Settings.ServersOf(c.Context(), team, channel)
	return map[string]any{"serverIds": append([]string{}, ids...), "fingerprint": fingerprint}, err
}

func (u *UI) apiAssignServers(c *call) (any, error) {
	in, err := body[struct {
		ServerIDs   []string
		Fingerprint string
	}](c)
	if err == nil && in.ServerIDs == nil {
		err = bad("Set serverIds to the IDs of all MCP servers of the channel.")
	}
	if err != nil {
		return nil, err
	}
	for _, id := range in.ServerIDs {
		if !pathValue.MatchString(id) {
			return nil, bad("serverIds holds something that is no ID.")
		}
	}
	if err := u.Settings.AssignServers(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("channel"), in.Fingerprint, in.ServerIDs); err != nil {
		return nil, err
	}
	return u.apiChannelServers(c)
}

type limitView struct {
	Tool       string `json:"tool"`
	DailyCalls *int   `json:"dailyCalls"`
	Calls      int    `json:"calls"`
}

func (u *UI) apiLimits(c *call) (any, error) {
	one, _, err := u.server(c)
	if err != nil {
		return nil, err
	}
	channel := c.PathValue("channel")
	if channel != "" {
		if _, err := u.Settings.Choices(c.Context(), one.TeamID, channel); err != nil {
			return nil, err
		}
	}
	stored, err := u.Settings.Limits(c.Context(), one.ID, channel)
	tools := make([]limitView, 0, len(stored))
	for _, l := range stored {
		tools = append(tools, limitView{l.Tool, l.Most, l.Calls})
	}
	day, ends := settings.Day(u.Settings.Now())
	return map[string]any{"day": day, "resetsAt": ends, "tools": tools}, err
}

func (u *UI) apiSetLimit(c *call) (any, error) {
	in, err := body[struct {
		Tool       string
		DailyCalls json.RawMessage
	}](c)
	if err == nil && (in.Tool == "" || in.DailyCalls == nil) {
		err = bad("Set tool, and dailyCalls to a number, or to null for no limit.")
	}
	if err != nil {
		return nil, err
	}
	if _, _, err := u.server(c); err != nil {
		return nil, err
	}
	calls := strings.Trim(strings.TrimSuffix(string(in.DailyCalls), "null"), `"`)
	if err := u.Settings.SetLimit(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("id"), c.PathValue("channel"), in.Tool, mostCalls(calls)); err != nil {
		return nil, err
	}
	return u.apiLimits(c)
}
