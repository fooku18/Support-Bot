package legacy

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"

	"lumi/internal/settings"
)

const ownerOfServer = "'mcp:' || case k.auth_kind when 'client_credentials' then 'client-secret' else 'bearer' end || ':' || a.team_id || ':' || a.id"

type remoteTools struct {
	Allowed []struct {
		Name string `json:"name"`
		Hash string `json:"schemaHash"`
	}
	Denied   []string
	Hints    map[string]string
	Reviewed []string
	Report   struct {
		Inventory []struct {
			Name  string         `json:"name"`
			Class settings.Class `json:"classification"`
			Hash  string         `json:"schemaHash"`
		} `json:"inventory"`
	}
}

func (r remoteTools) list() map[string]settings.ServerTool {
	tools := map[string]settings.ServerTool{}
	for _, f := range r.Report.Inventory {
		if f.Class != settings.Blocked {
			tools[f.Name] = settings.ServerTool{Class: f.Class, Hash: f.Hash, Listed: true, New: r.Reviewed != nil && !slices.Contains(r.Reviewed, f.Name)}
		}
	}
	edit := func(name string, class settings.Class, do func(t *settings.ServerTool)) {
		t, known := tools[name]
		if !known {
			t.Class = class
		}
		do(&t)
		tools[name] = t
	}
	for _, a := range r.Allowed {
		edit(a.Name, settings.Unmarked, func(t *settings.ServerTool) { t.Allowed, t.Hash = a.Hash, cmp.Or(t.Hash, a.Hash) })
	}
	for _, name := range r.Denied {
		edit(name, settings.ReadOnly, func(t *settings.ServerTool) { t.Denied = true })
	}
	for name, hint := range r.Hints {
		edit(name, settings.Unmarked, func(t *settings.ServerTool) { t.Hint = hint })
	}
	return tools
}

func (m *mover) takeServers(ctx context.Context) error {
	var on bool
	if err := m.each(ctx, "select enabled from mcp_settings", func(scan scanner) error { return scan(&on) }); err != nil {
		return err
	}
	opened := "0"
	if m.forMembers {
		opened = "a.members_can_assign"
	}
	n, given := 0, map[string]int{}
	err := m.each(ctx, `select a.id, a.team_id, a.slug, a.label, a.endpoint, case when a.mode = 'auto' then 1 else 0 end, a.give_to_new_channels, `+opened+`, a.created_at, a.allowed_json, a.denied_json, a.when_to_use_json,
			coalesce(r.names_json, 'null'), coalesce(t.report_json, 'null'), coalesce(k.bearer_enc, ''), `+ownerOfServer+`, coalesce(k.token_url, ''), coalesce(k.client_id, '')
		from mcp_servers a join installations i on i.team_id = a.team_id left join mcp_server_credentials k on k.server_id = a.id left join mcp_server_status t on t.server_id = a.id
			left join mcp_reviewed_inventory r on r.server_id = a.id and r.endpoint_revision = a.endpoint_revision order by a.created_at, a.id`, func(scan scanner) error {
		c := instance{kind: settings.Remote, secret: "token", enabled: on}
		var slug, endpoint, tokenURL, client, allowed, denied, hints, reviewed, report string
		var auto, newChannels, forMembers bool
		if err := scan(&c.id, &c.team, &slug, &c.label, &endpoint, &auto, &newChannels, &forMembers, &c.created, &allowed, &denied, &hints, &reviewed, &report, &c.sealed, &c.owner, &tokenURL, &client); err != nil {
			return err
		}
		c.given = map[string]any{"slug": slug, "endpoint": endpoint, "tokenUrl": tokenURL, "clientId": client}
		if tokenURL != "" {
			c.secret = "clientSecret"
		}
		var tools remoteTools
		c.broken = errors.Join(json.Unmarshal([]byte(allowed), &tools.Allowed), json.Unmarshal([]byte(denied), &tools.Denied), json.Unmarshal([]byte(hints), &tools.Hints),
			json.Unmarshal([]byte(reviewed), &tools.Reviewed), json.Unmarshal([]byte(report), &tools.Report)) != nil
		if came, err := m.takeConnection(ctx, c); !came || err != nil {
			return err
		}
		n++
		if newChannels {
			if given[c.team]++; given[c.team] > settings.MostServers {
				m.stays(`"Give to new channels" of the MCP server %q in %s: a new channel gets at most %d MCP servers.`, c.label, m.workspaces[c.team], settings.MostServers)
				newChannels = false
			}
		}
		if err := m.put(ctx, "insert into mcp_servers (connection_id, auto, new_channels, for_members) values ($1, $2, $3, $4)", c.id, auto, newChannels, forMembers); err != nil {
			return err
		}
		for name, t := range tools.list() {
			if err := m.put(ctx, `insert into mcp_tools (connection_id, name, class, reason, hash, input, reserved, confirms, listed, new, allowed, denied, hint) values ($1, $2, $3, '', $4, '{}', false, false, $5, $6, $7, $8, $9)`,
				c.id, name, t.Class, t.Hash, t.Listed, t.New, t.Allowed, t.Denied, t.Hint); err != nil {
				return err
			}
		}
		return nil
	})
	if n > 0 && !on {
		m.then("Turn on the MCP servers that channels may use, each on its page. The switch for all of them was off in the TypeScript version, so they come over turned off.")
	}
	return err
}

func (m *mover) takeLimits(ctx context.Context) error {
	limits, calls := 0, 0
	if err := m.each(ctx, `select a.server_id, a.team_id, null as channel_id, a.tool, a.daily_calls from workspace_mcp_limits a join installations i on i.team_id = a.team_id
		union all select a.server_id, a.team_id, a.channel_id, a.tool, a.daily_calls from channel_mcp_limits`+ofChannels, func(scan scanner) error {
		var server, team, tool string
		var channel *string
		var most int
		if err := scan(&server, &team, &channel, &tool, &most); err != nil || m.connections[server] == "" {
			return err
		}
		limits++
		return m.put(ctx, "insert into mcp_limits (connection_id, team_id, channel_id, tool, most) values ($1, $2, $3, $4, $5)", server, team, channel, tool, most)
	}); err != nil {
		return err
	}
	_, err := m.copy(ctx, "mcp_calls", []string{"connection_id", "tool", "day", "channel_id", "calls"}, "select server_id, tool, day, channel_id, calls from mcp_usage where calls > 0", func(scan scanner) ([]any, error) {
		var server, tool, day, channel string
		var n int
		if err := scan(&server, &tool, &day, &channel, &n); err != nil || m.connections[server] == "" {
			return nil, err
		}
		calls += n
		return []any{server, tool, day, channel, n}, nil
	})
	if limits > 0 {
		m.comes("%s of MCP tools.", count(limits, "daily limit", "daily limits"))
	}
	if calls > 0 {
		m.comes("%s of MCP tools in the last 30 days. Those of today count for the daily limits.", count(calls, "call", "calls"))
	}
	return err
}
