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
	id, team, kind, label, note, host string
	given                             map[string]any
	broken                            bool
	sealed, owner, secret             string
	enabled                           bool
	created                           int64
}

const usedIn = "(select team_id, channel_id, kind, instance_id from channel_tools union all select team_id, channel_id, 'mcp', server_id from channel_mcp_servers)" + ofChannels

func (m *mover) takeConnections(ctx context.Context) error {
	m.users = map[string][]string{}
	if err := m.each(ctx, "select a.instance_id, a.team_id, a.channel_id from "+usedIn+" order by a.team_id, c.name, a.channel_id", func(scan scanner) error {
		var id, team, channel string
		err := scan(&id, &team, &channel)
		m.users[id] = append(m.users[id], m.channel(team, channel))
		return err
	}); err != nil {
		return err
	}
	m.perKind = map[string]int{}
	if err := m.each(ctx, `select a.id, a.team_id, a.kind, a.label, coalesce(a.note, ''), coalesce(a.host, ''), a.settings_json, coalesce(a.credential_enc, ''), case when a.status = 'enabled' then 1 else 0 end, a.created_at
		from tool_instances a join installations i on i.team_id = a.team_id order by a.created_at, a.id`, func(scan scanner) error {
		c := instance{secret: "token"}
		var stored string
		if err := scan(&c.id, &c.team, &c.kind, &c.label, &c.note, &c.host, &stored, &c.sealed, &c.enabled, &c.created); err != nil {
			return err
		}
		c.owner, c.broken = c.id, json.Unmarshal([]byte(stored), &c.given) != nil
		_, err := m.takeConnection(ctx, c)
		return err
	}); err != nil {
		return err
	}
	if err := m.takeServers(ctx); err != nil {
		return err
	}
	var parts []string
	total := 0
	for _, k := range m.Kinds {
		if n := m.perKind[k.Name]; n > 0 {
			parts = append(parts, count(n, k.Title, k.Title))
			total += n
		}
	}
	if total > 0 {
		m.comes("%s with settings and credentials: %s.", count(total, "connection", "connections"), strings.Join(parts, ", "))
	}
	return nil
}

func (m *mover) takeConnection(ctx context.Context, c instance) (came bool, err error) {
	m.connections[c.id] = ""
	used := "No channel uses it."
	if channels := m.users[c.id]; len(channels) > 0 {
		used = "Used in " + strings.Join(channels, ", ") + "."
	}
	at := slices.IndexFunc(m.Kinds, func(k settings.Kind) bool { return k.Name == c.kind })
	if at < 0 {
		m.stays("The connection %q of the kind %s: this version has no such kind. %s", c.label, c.kind, used)
		return false, nil
	}
	kind := m.Kinds[at]
	held, opens := m.credential(kind, c)
	fitting, credential, err := c.fit(kind, held)
	if err != nil {
		m.stays("The connection %q (%s): %s. %s", c.label, kind.Title, strings.TrimSuffix(err.Error(), "."), used)
		return false, nil
	}
	switch {
	case !opens:
		m.stays("The credential of the connection %q (%s): %s. Enter it again.", c.label, kind.Title, unopened(c.sealed))
	case len(held) > 0 && len(credential) == 0:
		m.stays("The credential of the connection %q (%s): it does not look like one this version takes. Enter it again.", c.label, kind.Title)
	}
	m.connections[c.id] = c.team + "/" + c.kind
	m.perKind[c.kind]++
	return true, m.putConnection(ctx, c, fitting, credential)
}

func (c instance) fit(kind settings.Kind, held settings.Credential) (map[string]any, settings.Credential, error) {
	if c.broken {
		return nil, nil, &settings.Invalid{Text: "Its settings " + damaged}
	}
	given := map[string]any{}
	maps.Copy(given, c.given)
	for _, f := range kind.Fields {
		if f.Name == "host" || f.Name == "site" {
			given[f.Name] = c.host
		}
	}
	return kind.Fit(given, held)
}

func (m *mover) credential(kind settings.Kind, c instance) (held settings.Credential, opens bool) {
	if c.sealed == "" {
		return nil, true
	}
	plain, ok := unseal(m.key, c.sealed, c.owner)
	if !ok {
		return nil, false
	}
	held = settings.Credential{c.secret: plain}
	if !slices.ContainsFunc(kind.Fields, func(f settings.Field) bool { return f.Secret && f.Name == c.secret }) {
		held = settings.Credential{}
		if json.Unmarshal([]byte(plain), &held) != nil {
			held = settings.Credential{c.secret: plain}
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
	err := m.each(ctx, "select a.team_id, a.channel_id, a.kind, a.instance_id from "+usedIn, func(scan scanner) error {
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
