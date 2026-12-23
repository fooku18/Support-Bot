package ui

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"lumi/internal/settings"
)

func (u *UI) addConnections() {
	const connections = "/workspaces/{team}/tools"
	u.link(ofWorkspace, member, "Connections", connections, "connections")
	u.on("GET "+connections, member, u.connections)
	u.on("GET "+connections+"/new", admin, u.newConnection)
	u.on("POST "+connections, admin, u.addConnection)
	u.on("GET "+connections+"/{id}", member, u.connection)
	u.on("POST "+connections+"/{id}", admin, u.saveConnection)
	u.on("POST "+connections+"/{id}/check", admin, u.checkConnection)
	u.on("POST "+connections+"/{id}/enabled", admin, u.switchConnection)
	u.on("POST "+connections+"/{id}/delete", admin, u.deleteConnection)
}

func (u *UI) kind(name string) (settings.Kind, bool) {
	for _, k := range u.Toolbox.Kinds {
		if k.Name == name {
			return k.Kind, true
		}
	}
	return settings.Kind{Name: name, Title: name, About: "This version cannot use it."}, false
}

func (u *UI) kinds(also []settings.Connection) []settings.Kind {
	var out []settings.Kind
	for _, k := range u.Toolbox.Kinds {
		out = append(out, k.Kind)
	}
	for _, c := range also {
		if !slices.ContainsFunc(out, func(k settings.Kind) bool { return k.Name == c.Kind }) {
			k, _ := u.kind(c.Kind)
			out = append(out, k)
		}
	}
	return out
}

func (u *UI) stateOf(c settings.Connection) state {
	_, known := u.kind(c.Kind)
	switch {
	case !c.Enabled:
		return state{"idle", "Off", ""}
	case !known:
		return state{"bad", "Not working", "this version of the assistant cannot use it"}
	case c.Problem != "":
		return state{"bad", "Not working", c.Problem}
	case c.CheckedAt == nil:
		return state{"warn", "Not checked yet", ""}
	case c.Warning != "":
		return state{"warn", "Works partly", c.Warning}
	}
	return state{"good", "Works", ""}
}

type connectionRow struct {
	settings.Connection
	State state
	Title string
	Used  string
}

func (u *UI) connections(v *visit) error {
	all, err := u.Settings.Connections(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	stateOf, err := u.states(v.Context(), all)
	if err != nil {
		return err
	}
	order := []string{"bad", "warn", "good", "idle"}
	rows := make([]connectionRow, 0, len(all))
	for _, c := range all {
		k, _ := u.kind(c.Kind)
		rows = append(rows, connectionRow{c, stateOf(c), k.Title, count(len(c.Channels), "channel")})
	}
	slices.SortStableFunc(rows, func(a, b connectionRow) int {
		return cmp.Or(cmp.Compare(slices.Index(order, a.State.Tone), slices.Index(order, b.State.Tone)), strings.Compare(a.Label, b.Label))
	})
	return v.show("connections", page{Title: "Connections", Sub: "The services the assistant can use. A channel uses the ones chosen under its tools.", Data: rows})
}

type field struct {
	settings.Field
	Value  string
	Stored bool
}

type connectionPage struct {
	settings.Connection
	Kind    settings.Kind
	Known   bool
	Trouble *state
	Fields  []field
	Used    []link
	LastIn  string
	Checked *time.Time
	Server  *serverPage
}

func (u *UI) newConnection(v *visit) error {
	back := &link{Title: "Connections", Path: v.base() + "/tools"}
	kind, known := u.kind(v.FormValue("kind"))
	if !known {
		return v.show("connection-kinds", page{Title: "Add a connection", Back: back, Data: u.kinds(nil)})
	}
	return v.show("connection", page{Title: "Add " + kind.Title, Sub: kind.About, Back: back, Data: connectionPage{
		Connection: settings.Connection{Label: v.Typed("label", kind.Title), Note: v.Typed("note", "")}, Kind: kind, Known: true, Fields: v.fields(kind, nil, nil),
	}})
}

func (v *visit) fields(kind settings.Kind, stored map[string]any, held settings.Credential) []field {
	out := make([]field, 0, len(kind.Fields))
	for _, f := range kind.Fields {
		if f.Secret {
			out = append(out, field{f, "", held[f.Name] != ""})
			continue
		}
		out = append(out, field{f, v.Typed("field_"+f.Name, written(stored[f.Name])), false})
	}
	return out
}

func written(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case []any:
		var lines []string
		for _, one := range v {
			lines = append(lines, written(one))
		}
		return strings.Join(lines, "\n")
	}
	return ""
}

func (v *visit) connectionEdit(kind settings.Kind) settings.Edit {
	label, note := v.PostFormValue("label"), v.PostFormValue("note")
	e := settings.Edit{Label: &label, Note: &note, Settings: map[string]any{}, Credential: settings.Credential{}}
	for _, f := range kind.Fields {
		value := v.PostFormValue("field_" + f.Name)
		if f.Secret {
			e.Credential[f.Name] = value
		} else {
			e.Settings[f.Name] = value
		}
	}
	return e
}

func (u *UI) addConnection(v *visit) error {
	kind, known := u.kind(v.PostFormValue("kind"))
	if !known {
		return errMissing
	}
	c, err := u.Settings.SaveConnection(v.Context(), v.Actor(), v.Workspace.TeamID, "", kind, v.connectionEdit(kind))
	if err != nil {
		return v.again(err, u.newConnection)
	}
	return v.checked(c, "Connection added.")
}

func (v *visit) checked(c settings.Connection, notice string) error {
	if err := v.Toolbox.Check(v.Context(), c); err != nil {
		if v.Context().Err() != nil {
			return err
		}
		v.Log.Warn("connection not checked", "connection", c.ID, "kind", c.Kind, "error", err)
		notice += " Its service gave no answer to the check, which is repeated every few minutes."
	}
	return v.done(v.base()+"/tools/"+c.ID, notice)
}

func (u *UI) connection(v *visit) error {
	c, err := u.Settings.Connection(v.Context(), v.Workspace.TeamID, v.PathValue("id"))
	if err != nil {
		return err
	}
	kind, known := u.kind(c.Kind)
	stored := map[string]any{}
	if err := c.Read(&stored); err != nil {
		return err
	}
	names, err := u.names(v, c.TeamID)
	if err != nil {
		return err
	}
	held, _ := u.Settings.Open(c)
	stateOf, err := u.states(v.Context(), []settings.Connection{c})
	if err != nil {
		return err
	}
	now, trouble := stateOf(c), u.stateOf(c)
	label := c.Label
	c.Label, c.Note = v.Typed("label", c.Label), v.Typed("note", c.Note)
	data := connectionPage{Connection: c, Kind: kind, Known: known, Fields: v.fields(kind, stored, held), LastIn: names.of(c.UsedIn), Checked: c.CheckedAt}
	for _, id := range c.Channels {
		data.Used = append(data.Used, link{Title: names.of(id), Path: v.base() + "/channels/" + id + "/tools"})
	}
	if data.Server, err = u.serverPage(v, c); err != nil {
		return err
	}
	if trouble.Detail != "" {
		data.Trouble = &trouble
	}
	return v.show("connection", page{Title: label, Sub: kind.Title + ". " + kind.About, State: &now, Back: &link{Title: "Connections", Path: v.base() + "/tools"}, Data: data})
}

func (u *UI) known(v *visit) (settings.Connection, settings.Kind, error) {
	c, err := u.Settings.Connection(v.Context(), v.Workspace.TeamID, v.PathValue("id"))
	if err != nil {
		return c, settings.Kind{}, err
	}
	kind, known := u.kind(c.Kind)
	if !known {
		kind = settings.Kind{Name: c.Kind, Title: c.Kind}
	}
	return c, kind, nil
}

func (u *UI) saveConnection(v *visit) error {
	c, kind, err := u.known(v)
	if err == nil {
		c, err = u.Settings.SaveConnection(v.Context(), v.Actor(), c.TeamID, c.ID, kind, v.connectionEdit(kind))
	}
	if err != nil {
		return v.again(err, u.connection)
	}
	return v.checked(c, "Saved.")
}

func (u *UI) checkConnection(v *visit) error {
	c, _, err := u.known(v)
	if err != nil {
		return err
	}
	return v.checked(c, "Checked.")
}

func (u *UI) switchConnection(v *visit) error {
	on := v.PostFormValue("enabled") == "true"
	c, kind, err := u.known(v)
	if err == nil {
		c, err = u.Settings.SaveConnection(v.Context(), v.Actor(), c.TeamID, c.ID, kind, settings.Edit{Enabled: &on})
	}
	if err != nil {
		return v.again(err, u.connection)
	}
	if !on {
		return v.done(v.base()+"/tools/"+c.ID, "Turned off.")
	}
	return v.checked(c, "Turned on.")
}

func (u *UI) deleteConnection(v *visit) error {
	if err := u.Settings.DeleteConnection(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("id")); err != nil {
		return v.again(err, u.connection)
	}
	return v.done(v.base()+"/tools", "Connection deleted.")
}
