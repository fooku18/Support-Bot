package settings

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const (
	Remote       = "mcp"
	longestHint  = 300
	mostCalls    = 1_000_000
	MostServers  = 16
	keptCallDays = 30
)

type Class string

const (
	ReadOnly    Class = "read_only"
	Unmarked    Class = "unannotated"
	NameBlocked Class = "name_blocked"
	Blocked     Class = "blocked"
)

type FoundTool struct {
	Name     string          `json:"name"`
	Class    Class           `json:"class"`
	Reason   string          `json:"reason"`
	Hash     string          `json:"hash"`
	Input    json.RawMessage `json:"input"`
	Reserved bool            `json:"reserved"`
	Confirms bool            `json:"confirms"`
}

type ServerTool struct {
	Name     string `db:"name"`
	Class    Class  `db:"class"`
	Reason   string `db:"reason"`
	Hash     string `db:"hash"`
	Reserved bool   `db:"reserved"`
	Confirms bool   `db:"confirms"`
	Listed   bool   `db:"listed"`
	New      bool   `db:"new"`
	Allowed  string `db:"allowed"`
	Denied   bool   `db:"denied"`
	Hint     string `db:"hint"`
}

type Server struct {
	Auto        bool
	NewChannels bool
	ForMembers  bool
	Listed      bool
	Tools       []ServerTool
}

func (s Server) Offers(t ServerTool) bool {
	if !s.Listed {
		return false
	}
	if s.Auto {
		return t.Listed && t.Class == ReadOnly && !t.Denied
	}
	return t.Listed && t.Class != Blocked && t.Allowed != "" && t.Allowed == t.Hash
}

func (s Server) Tool(name string) (ServerTool, bool) {
	i := slices.IndexFunc(s.Tools, func(t ServerTool) bool { return t.Name == name })
	if i < 0 {
		return ServerTool{}, false
	}
	return s.Tools[i], true
}

func (s Server) News() []string {
	var out []string
	for _, t := range s.Tools {
		switch {
		case t.Listed && t.New:
			out = append(out, t.Name+" is new")
		case t.Allowed != "" && !t.Listed:
			out = append(out, t.Name+" disappeared")
		case t.Allowed != "" && t.Allowed != t.Hash:
			out = append(out, t.Name+" changed, review before use")
		}
	}
	return out
}

type serverRow struct {
	ID          string     `db:"connection_id"`
	Auto        bool       `db:"auto"`
	NewChannels bool       `db:"new_channels"`
	ForMembers  bool       `db:"for_members"`
	ListedAt    *time.Time `db:"listed_at"`
}

type toolRow struct {
	ID string `db:"connection_id"`
	ServerTool
}

func servers(ctx context.Context, q db.Querier, lock string, connections ...string) (map[string]Server, error) {
	rows, err := db.All[serverRow](ctx, q, "select connection_id, auto, new_channels, for_members, listed_at from mcp_servers where connection_id = any($1)"+lock, connections)
	if err != nil {
		return nil, err
	}
	out := map[string]Server{}
	for _, r := range rows {
		out[r.ID] = Server{Auto: r.Auto, NewChannels: r.NewChannels, ForMembers: r.ForMembers, Listed: r.ListedAt != nil}
	}
	tools, err := db.All[toolRow](ctx, q, "select connection_id, name, class, reason, hash, reserved, confirms, listed, new, allowed, denied, hint from mcp_tools where connection_id = any($1) order by name", connections)
	for _, t := range tools {
		s := out[t.ID]
		s.Tools = append(s.Tools, t.ServerTool)
		out[t.ID] = s
	}
	return out, err
}

func (s *Store) Servers(ctx context.Context, connections ...string) (map[string]Server, error) {
	return servers(ctx, s.db, "", connections...)
}

func (s *Store) Server(ctx context.Context, c Connection) (Server, error) {
	all, err := s.Servers(ctx, c.ID)
	return all[c.ID], err
}

func (s *Store) ToolInput(ctx context.Context, connection, tool string) (json.RawMessage, error) {
	var input json.RawMessage
	err := s.db.QueryRow(ctx, "select input from mcp_tools where connection_id = $1 and name = $2", connection, tool).Scan(&input)
	return input, err
}

func (s *Store) ListTools(ctx context.Context, c Connection, found []FoundTool) error {
	raw, err := json.Marshal(found)
	if err != nil {
		return err
	}
	_, err = s.change(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "select 1 from connections where id = $1 and version = $2 for share", c.ID, c.Version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errUnchanged
		}
		var before *time.Time
		if err := tx.QueryRow(ctx, "select listed_at from mcp_servers where connection_id = $1 for update", c.ID).Scan(&before); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "update mcp_tools set listed = false where connection_id = $1 and listed and name not in (select name from json_to_recordset($2) as f(name text))", c.ID, raw); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from mcp_tools where connection_id = $1 and not listed and allowed = '' and not denied and hint = ''", c.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `insert into mcp_tools as t (connection_id, name, class, reason, hash, input, reserved, confirms, new)
				select $1, name, class, reason, hash, input, reserved, confirms, $3 from json_to_recordset($2)
				as f(name text, class text, reason text, hash text, input json, reserved bool, confirms bool)
			on conflict (connection_id, name) do update set class = excluded.class, reason = excluded.reason, hash = excluded.hash, input = excluded.input,
				reserved = excluded.reserved, confirms = excluded.confirms, listed = true
				where not $3 or not t.listed or (t.class, t.reason, t.hash, t.confirms) is distinct from (excluded.class, excluded.reason, excluded.hash, excluded.confirms)`,
			c.ID, raw, before != nil); err != nil {
			return err
		}
		day, _ := Day(s.Now().AddDate(0, 0, -keptCallDays))
		if _, err := tx.Exec(ctx, "delete from mcp_calls where day < $1::date", day); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "update mcp_servers set listed_at = coalesce(listed_at, now()) where connection_id = $1", c.ID)
		return err
	})
	return err
}

func follow(ctx context.Context, tx pgx.Tx, id string, fresh bool, was, now map[string]any) error {
	if fresh {
		_, err := tx.Exec(ctx, "insert into mcp_servers (connection_id) values ($1)", id)
		return err
	}
	if was["endpoint"] == now["endpoint"] {
		return nil
	}
	if _, err := tx.Exec(ctx, "delete from mcp_tools where connection_id = $1", id); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "update mcp_servers set auto = false, listed_at = null where connection_id = $1", id)
	return err
}

type serverChange func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error)

func applyToServer(ctx context.Context, tx pgx.Tx, actor, team, id string, do serverChange) error {
	c, err := connection(ctx, tx, " for share of c", team, id)
	if err != nil {
		return err
	}
	if c.Kind != Remote {
		return unknown("MCP server")
	}
	was, err := servers(ctx, tx, " for update", id)
	if err != nil {
		return err
	}
	detail, err := do(ctx, tx, id, team, was[id])
	if err != nil {
		return err
	}
	if len(detail) == 0 {
		return errUnchanged
	}
	detail["workspace"], detail["label"] = team, c.Label
	return Record(ctx, tx, actor, "mcp.update", id, detail)
}

func (s *Store) changeServer(ctx context.Context, actor, team, id string, do serverChange) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error { return applyToServer(ctx, tx, actor, team, id, do) })
	return err
}

type Permissions struct {
	Auto   bool
	Seen   map[string]string
	Picked []string
}

const toolsMoved = "The tools of this server changed in the meantime. Look at them again before you save."

func (s *Store) SavePermissions(ctx context.Context, actor, team, id string, p Permissions) error {
	return s.changeServer(ctx, actor, team, id, permit(p))
}

func permit(p Permissions) serverChange {
	return func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error) {
		for name, hash := range p.Seen {
			if t, ok := was.Tool(name); !ok || was.Shown(t) != hash {
				return nil, conflict(toolsMoved)
			}
		}
		for _, t := range was.Tools {
			if _, seen := p.Seen[t.Name]; !seen && (t.Allowed != "" || t.Denied) {
				return nil, conflict(toolsMoved)
			}
		}
		picked := map[string]bool{}
		for _, name := range p.Picked {
			t, _ := was.Tool(name)
			if _, seen := p.Seen[name]; !seen || t.Class == Blocked || p.Auto && t.Class != ReadOnly {
				return nil, invalid("%q cannot be selected.", name)
			}
			picked[name] = true
		}
		detail := map[string]any{}
		if was.Auto != p.Auto {
			mode := map[bool]string{true: "auto", false: "custom"}
			detail["mode"] = map[string]any{"from": mode[was.Auto], "to": mode[p.Auto]}
		}
		if _, err := tx.Exec(ctx, "update mcp_servers set auto = $2 where connection_id = $1", id, p.Auto); err != nil {
			return nil, err
		}
		var named []string
		lists := map[string][]string{}
		for _, t := range was.Tools {
			now := t
			_, seen := p.Seen[t.Name]
			now.New, now.Allowed = t.New && !seen, ""
			switch {
			case !p.Auto:
				now.Denied = false
				if picked[t.Name] {
					now.Allowed = t.Hash
				}
			case seen && t.Class == ReadOnly:
				now.Denied = !picked[t.Name]
			}
			if now.Allowed != "" && t.Class == NameBlocked {
				named = append(named, t.Name)
			}
			if now == t {
				continue
			}
			for list, belongs := range map[string]bool{
				"allowed":           now.Allowed != "" && now.Allowed != t.Allowed,
				"no longer allowed": now.Allowed == "" && t.Allowed != "",
				"denied":            now.Denied && !t.Denied,
				"no longer denied":  t.Denied && !now.Denied,
				"seen":              t.New && !now.New,
			} {
				if belongs {
					lists[list] = append(lists[list], t.Name)
				}
			}
			if _, err := tx.Exec(ctx, "update mcp_tools set allowed = $3, denied = $4, new = $5 where connection_id = $1 and name = $2", id, t.Name, now.Allowed, now.Denied, now.New); err != nil {
				return nil, err
			}
		}
		for list, names := range lists {
			detail[list] = names
		}
		if len(detail) > 0 && len(named) > 0 {
			detail["nameBlockedAllowed"] = named
		}
		return detail, nil
	}
}

func (s Server) Shown(t ServerTool) string {
	state := t.Hash
	if !t.Listed {
		state = "gone"
	}
	return fmt.Sprintf("%.1s %.12s %.12s %t %t", t.Class, state, t.Allowed, t.Denied, s.Auto)
}

func (s *Store) SaveHints(ctx context.Context, actor, team, id string, hints map[string]string) error {
	return s.changeServer(ctx, actor, team, id, hint(hints))
}

func hintAll(hints map[string]string) serverChange {
	return func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error) {
		all := maps.Clone(hints)
		for _, t := range was.Tools {
			if _, given := all[t.Name]; !given {
				all[t.Name] = ""
			}
		}
		return hint(all)(ctx, tx, id, team, was)
	}
}

func hint(hints map[string]string) serverChange {
	return func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error) {
		changed := map[string]any{}
		for _, name := range slices.Sorted(maps.Keys(hints)) {
			hint := strings.Join(strings.Fields(hints[name]), " ")
			if utf8.RuneCountInString(hint) > longestHint || control.MatchString(hint) {
				return nil, invalid("“When to use” of %s must have at most %d characters.", name, longestHint)
			}
			t, ok := was.Tool(name)
			if !ok && hint != "" {
				return nil, invalid("The server does not offer %q.", name)
			}
			if hint == t.Hint {
				continue
			}
			changed[name] = map[string]any{"from": t.Hint, "to": hint}
			if _, err := tx.Exec(ctx, "update mcp_tools set hint = $3 where connection_id = $1 and name = $2", id, name, hint); err != nil {
				return nil, err
			}
		}
		if len(changed) == 0 {
			return nil, nil
		}
		return map[string]any{"when to use": changed}, nil
	}
}

func (s *Store) GiveToNewChannels(ctx context.Context, actor, team, id string, on bool) error {
	return s.changeServer(ctx, actor, team, id, giveToNew(on))
}

func giveToNew(on bool) serverChange {
	return func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error) {
		if was.NewChannels == on {
			return nil, nil
		}
		var others int
		if err := tx.QueryRow(ctx, "select count(*) from mcp_servers join connections on id = connection_id where team_id = $1 and new_channels", team).Scan(&others); err != nil {
			return nil, err
		}
		if on && others >= MostServers {
			return nil, conflict("New channels can get at most %d MCP servers.", MostServers)
		}
		_, err := tx.Exec(ctx, "update mcp_servers set new_channels = $2 where connection_id = $1", id, on)
		return map[string]any{"new channels": on}, err
	}
}

func (s *Store) OpenToMembers(ctx context.Context, actor, team, id string, on bool) error {
	return s.changeServer(ctx, actor, team, id, openToMembers(on))
}

func openToMembers(on bool) serverChange {
	return func(ctx context.Context, tx pgx.Tx, id, team string, was Server) (map[string]any, error) {
		if was.ForMembers == on {
			return nil, nil
		}
		_, err := tx.Exec(ctx, "update mcp_servers set for_members = $2 where connection_id = $1", id, on)
		return map[string]any{"channel members": on}, err
	}
}

type Limit struct {
	Tool  string `db:"tool"`
	Most  *int   `db:"most"`
	Calls int    `db:"calls"`
}

func (l Limit) Reached() bool { return l.Most != nil && l.Calls >= *l.Most }

func Day(now time.Time) (day, ends string) {
	now = now.UTC()
	return now.Format(time.DateOnly), now.AddDate(0, 0, 1).Format(time.DateOnly) + "T00:00:00Z"
}

func (s *Store) Limits(ctx context.Context, connection, channel string) ([]Limit, error) {
	day, _ := Day(s.Now())
	return db.All[Limit](ctx, s.db, `with used as (
			select tool, sum(calls)::int as calls from mcp_calls where connection_id = $1 and day = $3::date and $2 in ('', channel_id) group by tool having sum(calls) > 0
		), limited as (select tool, most from mcp_limits where connection_id = $1 and coalesce(channel_id, '') = $2)
		select tool, most, coalesce(calls, 0) as calls from used full join limited using (tool) order by tool`, connection, channel, day)
}

func (s *Store) SetLimit(ctx context.Context, actor, team, id, channel, tool string, most *int) error {
	if control.MatchString(tool) {
		return invalid("The server does not offer %q.", tool)
	}
	if most != nil && (*most < 0 || *most > mostCalls) {
		return invalid("A daily limit is a whole number from 0 to %d, or empty for no limit.", mostCalls)
	}
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		c, err := connection(ctx, tx, " for share of c", team, id)
		if err != nil {
			return err
		}
		action, where := "workspace.mcpLimit", team
		if channel != "" {
			action, where = "channel.mcpLimit", target(team, channel)
			if _, err := lockChoices(ctx, tx, team, channel); err != nil {
				return err
			}
		}
		var known bool
		var was *int
		if err := tx.QueryRow(ctx, `select exists (select 1 from mcp_tools where connection_id = $1 and name = $3 and class <> 'blocked'),
			(select most from mcp_limits where connection_id = $1 and coalesce(channel_id, '') = $2 and tool = $3)`, c.ID, channel, tool).Scan(&known, &was); err != nil {
			return err
		}
		if was == nil && most == nil || was != nil && most != nil && *was == *most {
			return errUnchanged
		}
		if was == nil && !known {
			return invalid("The server does not offer %q.", tool)
		}
		if most == nil {
			_, err = tx.Exec(ctx, "delete from mcp_limits where connection_id = $1 and coalesce(channel_id, '') = $2 and tool = $3", c.ID, channel, tool)
		} else {
			_, err = tx.Exec(ctx, `insert into mcp_limits (connection_id, team_id, channel_id, tool, most) values ($1, $2, nullif($3, ''), $4, $5)
				on conflict (connection_id, channel_id, tool) do update set most = excluded.most`, c.ID, team, channel, tool, *most)
		}
		if err != nil {
			return err
		}
		return Record(ctx, tx, actor, action, where, map[string]any{"server": c.Label, "tool": tool, "calls per day": map[string]any{"from": was, "to": most}})
	})
	return err
}

type LimitReached struct {
	Channel bool
	Direct  bool
	Most    int
	Ends    string
}

func (l *LimitReached) Error() string {
	where := "the workspace"
	switch {
	case l.Direct:
		where = "direct messages"
	case l.Channel:
		where = "this channel"
	}
	if l.Most == 0 {
		return fmt.Sprintf("An administrator blocked this tool for %s with a daily limit of 0 calls. A new day does not change that; do not retry", where)
	}
	return fmt.Sprintf("The daily limit for %s of %d calls of this tool is reached. It resets at %s; do not retry before then", where, l.Most, l.Ends)
}

func (s *Store) CountCall(ctx context.Context, connection, channel, tool string) (undo func(ctx context.Context) error, err error) {
	channel = Profile(channel)
	day, ends := Day(s.Now())
	err = s.db.Tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select 1 from connections where id = $1 for no key update", connection); err != nil {
			return err
		}
		rows, err := db.All[struct {
			Channel bool `db:"channel"`
			Most    int  `db:"most"`
			Used    int  `db:"used"`
		}](ctx, tx, `select channel_id is not null as channel, most, coalesce((select sum(calls) from mcp_calls c
				where c.connection_id = l.connection_id and c.tool = l.tool and c.day = $4::date and (l.channel_id is null or c.channel_id = l.channel_id)), 0)::int as used
			from mcp_limits l where connection_id = $1 and tool = $3 and (channel_id is null or channel_id = $2) order by channel desc`, connection, channel, tool, day)
		if err != nil {
			return err
		}
		for _, l := range rows {
			if l.Used >= l.Most {
				return &LimitReached{l.Channel, l.Channel && channel == DirectID, l.Most, ends}
			}
		}
		_, err = tx.Exec(ctx, `insert into mcp_calls as c (connection_id, tool, day, channel_id, calls) values ($1, $2, $3::date, $4, 1)
			on conflict (connection_id, tool, day, channel_id) do update set calls = c.calls + 1`, connection, tool, day, channel)
		return err
	})
	return func(ctx context.Context) error {
		_, err := s.db.Exec(ctx, "update mcp_calls set calls = calls - 1 where connection_id = $1 and tool = $2 and day = $3::date and channel_id = $4 and calls > 0", connection, tool, day, channel)
		return err
	}, err
}

func (c Connection) Slot() string {
	if c.Kind == Remote {
		return c.ID
	}
	return c.Kind
}

func (s *Store) ServersOf(ctx context.Context, team, channel string) (ids []string, fingerprint string, err error) {
	return serversOf(ctx, s.db, team, channel)
}

func serversOf(ctx context.Context, q db.Querier, team, channel string) ([]string, string, error) {
	ids, err := db.Strings(ctx, q, "select connection_id from channel_connections where team_id = $1 and channel_id = $2 and kind = $3 order by connection_id", team, channel, Remote)
	return ids, fingerprint(append([]string{team, channel}, ids...)), err
}

func (s *Store) OpenServersOf(ctx context.Context, team, channel string) (open []string, fingerprint string, err error) {
	_, used, err := serversOf(ctx, s.db, team, channel)
	if err != nil {
		return nil, "", err
	}
	return openServers(ctx, s.db, team, used)
}

func openServers(ctx context.Context, q db.Querier, team, used string) ([]string, string, error) {
	open, err := db.Strings(ctx, q, "select connection_id from mcp_servers join connections on id = connection_id where team_id = $1 and for_members order by connection_id", team)
	return open, fingerprint([]any{used, open}), err
}

func (s *Store) AssignServers(ctx context.Context, actor, team, channel, fingerprint string, ids []string) error {
	return s.assignServers(ctx, actor, team, channel, fingerprint, ids, false)
}

func (s *Store) AssignOpenServers(ctx context.Context, actor, team, channel, fingerprint string, ids []string) error {
	return s.assignServers(ctx, actor, team, channel, fingerprint, ids, true)
}

func (s *Store) assignServers(ctx context.Context, actor, team, channel, fingerprint string, ids []string, onlyOpen bool) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		if _, err := lockChoices(ctx, tx, team, channel); err != nil {
			return err
		}
		was, now, err := serversOf(ctx, tx, team, channel)
		var open []string
		if err == nil && onlyOpen {
			open, now, err = openServers(ctx, tx, team, now)
		}
		if err != nil {
			return err
		}
		if now != fingerprint {
			return conflict("The MCP servers of this channel changed in the meantime. Read them again before you save.")
		}
		changes := map[string]string{}
		for _, id := range was {
			changes[id] = ""
		}
		for _, id := range ids {
			changes[id] = id
		}
		if onlyOpen {
			maps.DeleteFunc(changes, func(id, _ string) bool { return !slices.Contains(open, id) })
		}
		return assignAll(ctx, tx, actor, team, channel, true, changes)
	})
	return err
}

func atMostServers(ctx context.Context, tx pgx.Tx, team, channel string) error {
	ids, _, err := serversOf(ctx, tx, team, channel)
	if err == nil && len(ids) > MostServers {
		return conflict("A channel can use at most %d MCP servers.", MostServers)
	}
	return err
}
