package legacy

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"lumi/internal/redact"
	"lumi/internal/settings"
)

type instance struct {
	id, team, kind, label, note, host, settings, sealed string
	enabled                                             bool
	created                                             int64
}

func (m *mover) takeConnections(ctx context.Context) error {
	users, err := m.users(ctx)
	if err != nil {
		return err
	}
	perKind := map[string]int{}
	err = m.each(ctx, `select a.id, a.team_id, a.kind, a.label, coalesce(a.note, ''), coalesce(a.host, ''), a.settings_json, coalesce(a.credential_enc, ''), case when a.status = 'enabled' then 1 else 0 end, a.created_at
		from tool_instances a join installations i on i.team_id = a.team_id order by a.created_at, a.id`, func(scan scanner) error {
		var c instance
		if err := scan(&c.id, &c.team, &c.kind, &c.label, &c.note, &c.host, &c.settings, &c.sealed, &c.enabled, &c.created); err != nil {
			return err
		}
		m.connections[c.id] = ""
		used := "No channel uses it."
		if channels := users[c.id]; len(channels) > 0 {
			used = "Used in " + strings.Join(channels, ", ") + "."
		}
		at := slices.IndexFunc(m.Kinds, func(k settings.Kind) bool { return k.Name == c.kind })
		if at < 0 {
			m.stays("The connection %q of the kind %s: this version has no such kind. %s", c.label, c.kind, used)
			return nil
		}
		kind := m.Kinds[at]
		held, opens := m.credential(kind, c)
		var fitting map[string]any
		var credential settings.Credential
		given, err := c.given(kind)
		if err == nil {
			fitting, credential, err = kind.Fit(given, held)
		}
		if err != nil {
			m.stays("The connection %q (%s): %s %s", c.label, kind.Title, err, used)
			return nil
		}
		switch {
		case !opens:
			m.stays("The credential of the connection %q (%s): %s. Enter it again.", c.label, kind.Title, unopened(c.sealed))
		case len(held) > 0 && len(credential) == 0:
			m.stays("The credential of the connection %q (%s): it does not look like one this version takes. Enter it again.", c.label, kind.Title)
		}
		m.connections[c.id] = c.team + "/" + c.kind
		perKind[kind.Title]++
		return m.putConnection(ctx, c, fitting, credential)
	})
	if err != nil {
		return err
	}
	var parts []string
	total := 0
	for _, k := range m.Kinds {
		if n := perKind[k.Title]; n > 0 {
			parts = append(parts, count(n, k.Title, k.Title))
			total += n
		}
	}
	if total > 0 {
		m.comes("%s with settings and credentials: %s.", count(total, "connection", "connections"), strings.Join(parts, ", "))
	}
	return nil
}

func (m *mover) users(ctx context.Context) (map[string][]string, error) {
	out := map[string][]string{}
	err := m.each(ctx, "select a.instance_id, a.team_id, a.channel_id from channel_tools a join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id order by a.team_id, c.name, a.channel_id", func(scan scanner) error {
		var id, team, channel string
		err := scan(&id, &team, &channel)
		out[id] = append(out[id], m.channel(team, channel))
		return err
	})
	return out, err
}

func (c instance) given(kind settings.Kind) (map[string]any, error) {
	var stored map[string]any
	if json.Unmarshal([]byte(c.settings), &stored) != nil {
		return nil, &settings.Invalid{Text: "Its settings " + damaged}
	}
	given := map[string]any{}
	maps.Copy(given, stored)
	for _, f := range kind.Fields {
		if f.Name == "host" || f.Name == "site" {
			given[f.Name] = c.host
		}
	}
	return given, nil
}

func (m *mover) credential(kind settings.Kind, c instance) (held settings.Credential, opens bool) {
	if c.sealed == "" {
		return nil, true
	}
	plain, ok := unseal(m.key, c.sealed, c.id)
	if !ok {
		return nil, false
	}
	held = settings.Credential{"token": plain}
	if !slices.ContainsFunc(kind.Fields, func(f settings.Field) bool { return f.Secret && f.Name == "token" }) {
		held = settings.Credential{}
		if json.Unmarshal([]byte(plain), &held) != nil {
			held = settings.Credential{"token": plain}
		}
	}
	for _, value := range held {
		redact.Hold(value)
	}
	return held, true
}

func (m *mover) putConnection(ctx context.Context, c instance, fitting map[string]any, credential settings.Credential) error {
	raw, err := json.Marshal(fitting)
	if err != nil {
		return err
	}
	var sealed []byte
	if len(credential) > 0 {
		plain, err := json.Marshal(credential)
		if err != nil {
			return err
		}
		sealed = m.Box.Seal(string(plain), c.id)
	}
	return m.put(ctx, "insert into connections (id, team_id, kind, label, note, settings, credential, enabled, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
		c.id, c.team, c.kind, c.label, c.note, raw, sealed, c.enabled, moment(c.created))
}

func (m *mover) takeTools(ctx context.Context) error {
	taken, broken := 0, 0
	err := m.each(ctx, "select a.team_id, a.channel_id, a.kind, a.instance_id from channel_tools a join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id join installations i on i.team_id = a.team_id", func(scan scanner) error {
		var team, channel, kind, id string
		if err := scan(&team, &channel, &kind, &id); err != nil {
			return err
		}
		switch came, known := m.connections[id]; {
		case known && came == "":
			return nil
		case came != team+"/"+kind:
			broken++
			return nil
		}
		taken++
		return m.put(ctx, "insert into channel_connections (team_id, channel_id, kind, connection_id) values ($1, $2, $3, $4)", team, channel, kind, id)
	})
	if taken > 0 {
		m.comes("%s.", count(taken, "tool chosen for a channel", "tools chosen for channels"))
	}
	if broken > 0 {
		m.stays("%s: the connection is gone or belongs elsewhere.", count(broken, "tool chosen for a channel", "tools chosen for channels"))
	}
	return err
}
