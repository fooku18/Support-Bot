package settings

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

type Channel struct {
	TeamID                string `db:"team_id"`
	ChannelID             string `db:"channel_id"`
	Name                  string `db:"name"`
	Private               bool   `db:"private"`
	Enabled               bool   `db:"enabled"`
	Test                  bool   `db:"test"`
	Model                 string `db:"model"`
	PlanningModel         string `db:"planning_model"`
	CodingModel           string `db:"coding_model"`
	Effort                string `db:"effort"`
	WorkspaceInstructions string `db:"workspace_instructions"`
	Instructions          string `db:"instructions"`
	AutoReplies           bool   `db:"auto_replies"`
	NewThreads            bool   `db:"new_threads"`
	CrossPost             bool   `db:"cross_post"`
	Shared                bool   `db:"shared"`
	SharedConfirmed       bool   `db:"shared_confirmed"`
}

const (
	DirectID   = "direct"
	DirectName = "Direct messages"
)

func IsDirect(channel string) bool { return strings.HasPrefix(channel, "D") }

func Profile(channel string) string {
	if IsDirect(channel) {
		return DirectID
	}
	return channel
}

const AddDirect = "insert into channels (team_id, channel_id, name, private, enabled, auto_replies) values ($1, '" + DirectID + "', '" + DirectName + "', true, false, false) on conflict do nothing"

func (c Channel) Waits() bool { return c.Enabled && c.Shared && !c.SharedConfirmed }

func AnswersTo(followUps, newThreads bool) string {
	switch {
	case followUps && newThreads:
		return "mentions, follow-ups and new top-level messages"
	case followUps:
		return "mentions and follow-ups"
	case newThreads:
		return "mentions and new top-level messages"
	}
	return "mentions"
}

type Overview struct {
	Channel
	OwnModel bool `db:"own_model"`
	Tools    int  `db:"tools"`
}

const channelColumns = `c.team_id, c.channel_id, c.name, c.private, c.enabled, c.test, c.shared, c.shared_confirmed,
	coalesce(nullif(c.model, ''), w.model) as model,
	coalesce(nullif(c.planning_model, ''), w.planning_model) as planning_model,
	coalesce(nullif(c.coding_model, ''), w.coding_model) as coding_model,
	coalesce(nullif(c.effort, ''), w.effort) as effort,
	w.instructions as workspace_instructions, c.instructions,
	c.auto_replies, c.new_threads, w.cross_post and not c.private as cross_post`

const (
	butDirect      = " and c.channel_id <> '" + DirectID + "'"
	fromChannels   = " from channels c join workspaces w on w.team_id = c.team_id"
	selectChannels = "select " + channelColumns + fromChannels
	selectOverview = "select " + channelColumns + `, c.model || c.planning_model || c.coding_model || c.effort <> '' as own_model,
		(select count(*) from channel_connections a where a.team_id = c.team_id and a.channel_id = c.channel_id) as tools` + fromChannels
)

func (s *Store) Channel(ctx context.Context, team, channel string) (Channel, error) {
	return oneChannel(ctx, s.db, "", team, channel)
}

func LockChannel(ctx context.Context, tx pgx.Tx, team, channel string) (Channel, error) {
	return oneChannel(ctx, tx, " for no key update of c", team, channel)
}

func oneChannel(ctx context.Context, q db.Querier, lock, team, channel string) (Channel, error) {
	channel = Profile(channel)
	c, err := db.One[Channel](ctx, q, selectChannels+" where c.team_id = $1 and c.channel_id = $2"+lock, team, channel)
	if errors.Is(err, db.ErrNotFound) {
		return Channel{TeamID: team, ChannelID: channel}, nil
	}
	return c, err
}

func (s *Store) Channels(ctx context.Context, team string) ([]Channel, error) {
	return db.All[Channel](ctx, s.db, selectChannels+" where c.team_id = $1"+butDirect+" order by c.name, c.channel_id", team)
}

func (s *Store) ChannelsWithID(ctx context.Context, channel string) ([]Channel, error) {
	return db.All[Channel](ctx, s.db, selectChannels+" where c.channel_id = $1"+butDirect+" order by c.team_id", channel)
}

func (s *Store) ChannelOverviews(ctx context.Context, team string) ([]Overview, error) {
	return db.All[Overview](ctx, s.db, selectOverview+" where c.team_id = $1"+butDirect+" order by c.name, c.channel_id", team)
}

type Place struct {
	TeamID, ChannelID, Name string
	Private, Shared         bool
}

func (s *Store) TurnOn(ctx context.Context, actor string, p Place) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		var paired bool
		if err := tx.QueryRow(ctx, "select exists (select 1 from workspaces where team_id = $1)", p.TeamID).Scan(&paired); err != nil {
			return err
		}
		if !paired {
			return unknown("workspace")
		}
		tag, err := tx.Exec(ctx, "insert into channels (team_id, channel_id, name, private, shared, shared_confirmed, enabled) values ($1, $2, $3, $4, $5, $5, true) on conflict do nothing",
			p.TeamID, p.ChannelID, p.Name, p.Private, p.Shared)
		if err != nil {
			return err
		}
		first := tag.RowsAffected() == 1
		if !first {
			tag, err = tx.Exec(ctx, `update channels set enabled = true, name = $3, private = $4, shared = $5, shared_confirmed = $5
				where team_id = $1 and channel_id = $2 and (not enabled or $5 and not shared_confirmed)`, p.TeamID, p.ChannelID, p.Name, p.Private, p.Shared)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return errUnchanged
			}
		}
		detail := map[string]any{"name": p.Name}
		if p.Shared {
			detail["shared"] = true
		}
		if err := Record(ctx, tx, actor, "channel.enable", target(p.TeamID, p.ChannelID), detail); err != nil {
			return err
		}
		if !first || p.Shared {
			return nil
		}
		return giveDefaultTools(ctx, tx, actor, p)
	})
	return err
}

func (s *Store) TurnOnDirect(ctx context.Context, actor, team string) error {
	return s.updateChannel(ctx, actor, "channel.enable", team, DirectID, "enabled = true where not enabled", nil)
}

func (s *Store) SeeShared(ctx context.Context, team, channel string, shared bool) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "update channels set shared = $3, shared_confirmed = false where team_id = $1 and channel_id = $2 and shared <> $3", team, channel, shared)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errUnchanged
		}
		return Record(ctx, tx, "slack:"+team, "channel.shared", target(team, channel), map[string]any{"shared": shared})
	})
	return err
}

func target(team, channel string) string { return team + "/" + channel }

type assignment struct {
	Slot         string `db:"slot"`
	ConnectionID string `db:"connection_id"`
}

func giveDefaultTools(ctx context.Context, tx pgx.Tx, actor string, p Place) error {
	given, err := db.All[assignment](ctx, tx, `insert into channel_connections (team_id, channel_id, kind, connection_id)
		select team_id, $2, kind, id from (select distinct on (kind) * from connections where team_id = $1 and enabled and kind <> $3 order by kind, created_at, id) oldest
		union all select team_id, $2, kind, id from connections join mcp_servers on connection_id = id where team_id = $1 and enabled and new_channels
		returning slot, connection_id`, p.TeamID, p.ChannelID, Remote)
	if err != nil || len(given) == 0 {
		return err
	}
	tools := map[string]any{}
	for _, a := range given {
		tools[a.Slot] = a.ConnectionID
	}
	return Record(ctx, tx, actor, "tool.assignments", target(p.TeamID, p.ChannelID), tools)
}

func (s *Store) TurnOff(ctx context.Context, actor, team, channel string) error {
	return s.updateChannel(ctx, actor, "channel.disable", team, channel, "enabled = false where enabled", nil)
}

func (s *Store) MarkTest(ctx context.Context, actor, team, channel string, test bool) error {
	return s.updateChannel(ctx, actor, "channel.test", team, channel, "test = not test where test <> $3", map[string]any{"test": test}, test)
}

func (s *Store) updateChannel(ctx context.Context, actor, action, team, channel, set string, detail map[string]any, args ...any) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		if _, err := lockChoices(ctx, tx, team, channel); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "update channels set "+set+" and team_id = $1 and channel_id = $2", append([]any{team, channel}, args...)...)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errUnchanged
		}
		return Record(ctx, tx, actor, action, target(team, channel), detail)
	})
	return err
}

func (s *Store) ResetChannel(ctx context.Context, actor, team, channel string) error {
	if channel == DirectID {
		return unknown("channel")
	}
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		was, err := lockChoices(ctx, tx, team, channel)
		if err != nil {
			return err
		}
		detail := fields(was)
		if err := recordTriggers(ctx, tx, team, channel, detail); err != nil {
			return err
		}
		var own []string
		if err := tx.QueryRow(ctx, "select array_agg(slug order by slug) from skills where team_id = $1 and channel_id = $2", team, channel).Scan(&own); err != nil {
			return err
		}
		if len(own) > 0 {
			detail["skills"] = own
		}
		budget := ""
		if err := tx.QueryRow(ctx, "select coalesce((select usd::text from budgets where team_id = $1 and channel_id = $2), '')", team, channel).Scan(&budget); err != nil {
			return err
		}
		if budget != "" {
			detail["budget"] = budget
		}
		if _, err := tx.Exec(ctx, "delete from channels where team_id = $1 and channel_id = $2", team, channel); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "channel.delete", target(team, channel), detail)
	})
	return err
}

type Choices struct {
	Defaults
	AutoReplies bool `db:"auto_replies" json:"autoReplies"`
	NewThreads  bool `db:"new_threads" json:"newThreads"`
}

func (c Choices) Fingerprint() string { return fingerprint(c) }

func (d Defaults) Fingerprint() string { return fingerprint(d) }

func fingerprint(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:16])
}

const selectChoices = "select " + defaultColumns + ", auto_replies, new_threads from channels where team_id = $1 and channel_id = $2"

func choices(ctx context.Context, q db.Querier, sql, team, channel string) (Choices, error) {
	c, err := db.One[Choices](ctx, q, sql, team, channel)
	if errors.Is(err, db.ErrNotFound) {
		return c, unknown("channel")
	}
	return c, err
}

func lockChoices(ctx context.Context, tx pgx.Tx, team, channel string) (Choices, error) {
	return choices(ctx, tx, selectChoices+" for update", team, channel)
}

func (s *Store) Choices(ctx context.Context, team, channel string) (Choices, error) {
	return choices(ctx, s.db, selectChoices, team, channel)
}

type With func(ctx context.Context, tx pgx.Tx, was, now Choices) error

func (s *Store) SaveChoices(ctx context.Context, actor, team, channel, fingerprint string, edit func(*Choices), with ...With) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		was, err := lockChoices(ctx, tx, team, channel)
		if err != nil {
			return err
		}
		now := was
		edit(&now)
		if err := s.check(was.Defaults, &now.Defaults); err != nil {
			return err
		}
		if now == was {
			return errUnchanged
		}
		if was.Fingerprint() != fingerprint {
			return conflict("The settings of this channel changed in the meantime. Look at them again before you save.")
		}
		if _, err := tx.Exec(ctx, "update channels set "+setDefaultsClause+", auto_replies = $6, new_threads = $7 where team_id = $8 and channel_id = $9",
			append(now.values(), now.AutoReplies, now.NewThreads, team, channel)...); err != nil {
			return err
		}
		for _, also := range with {
			if err := also(ctx, tx, was, now); err != nil {
				return err
			}
		}
		return Record(ctx, tx, actor, "channel.settings", target(team, channel), difference(was, now))
	})
}

func (s *Store) Assign(ctx context.Context, actor, team, channel string, tools map[string]string) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		if _, err := lockChoices(ctx, tx, team, channel); err != nil {
			return err
		}
		return assignAll(ctx, tx, actor, team, channel, false, tools)
	})
}

type ServerOff struct {
	ID         string `db:"id"`
	Label      string `db:"label"`
	ForMembers bool   `db:"for_members"`
	Problem    string `db:"problem"`
	Within     bool   `db:"within"`
}

func (s *Store) serversOff(ctx context.Context, team, channel string) ([]ServerOff, error) {
	return db.All[ServerOff](ctx, s.db, `select c.id, c.label, for_members, c.problem,
			exists (select 1 from channels h where h.team_id = $1 and h.channel_id = $2 and not h.shared) as within
		from connections c join mcp_servers on connection_id = c.id
		where c.team_id = $1 and c.enabled and not exists (select 1 from channel_connections a where a.team_id = $1 and a.channel_id = $2 and a.connection_id = c.id)
		order by c.label, c.id`, team, channel)
}

func (s *Store) ServersOff(ctx context.Context, team, channel string) (forMembers, forAdmins []string, err error) {
	rows, err := s.serversOff(ctx, team, channel)
	for _, r := range rows {
		if r.ForMembers {
			forMembers = append(forMembers, r.Label)
		} else {
			forAdmins = append(forAdmins, r.Label)
		}
	}
	return forMembers, forAdmins, err
}

func (s *Store) WorkingServersOff(ctx context.Context, team, channel string) ([]ServerOff, error) {
	rows, err := s.serversOff(ctx, team, channel)
	if err != nil {
		return nil, err
	}
	rows = slices.DeleteFunc(rows, func(r ServerOff) bool { return !r.Within || r.Problem != "" })
	if len(rows) == 0 {
		return nil, nil
	}
	ids := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	known, err := s.Servers(ctx, ids...)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(r ServerOff) bool { return !slices.ContainsFunc(known[r.ID].Tools, known[r.ID].Offers) }), nil
}

func assignAll(ctx context.Context, tx pgx.Tx, actor, team, channel string, servers bool, tools map[string]string) error {
	rows, err := db.All[assignment](ctx, tx, "select slot, connection_id from channel_connections where team_id = $1 and channel_id = $2", team, channel)
	if err != nil {
		return err
	}
	was := map[string]string{}
	for _, a := range rows {
		was[a.Slot] = a.ConnectionID
	}
	detail := map[string]any{}
	for _, slot := range slices.Sorted(maps.Keys(tools)) {
		id := tools[slot]
		if id == was[slot] {
			continue
		}
		if remote := slot == cmp.Or(id, was[slot]); remote != servers {
			return invalid("MCP servers are given to a channel in a list of their own.")
		}
		if err := assign(ctx, tx, team, channel, slot, id); err != nil {
			return err
		}
		detail[slot] = map[string]any{"from": was[slot], "to": id}
	}
	if len(detail) == 0 {
		return errUnchanged
	}
	if err := atMostServers(ctx, tx, team, channel); err != nil {
		return err
	}
	return Record(ctx, tx, actor, "tool.assignments", target(team, channel), detail)
}

func assign(ctx context.Context, tx pgx.Tx, team, channel, slot, id string) error {
	if id == "" {
		_, err := tx.Exec(ctx, "delete from channel_connections where team_id = $1 and channel_id = $2 and slot = $3", team, channel, slot)
		return err
	}
	c, err := connection(ctx, tx, " for share of c", team, id)
	if errors.Is(err, db.ErrNotFound) || err == nil && c.Slot() != slot {
		return invalid("This workspace has no %s connection %q.", slot, id)
	}
	if err != nil {
		return err
	}
	if !c.Enabled {
		return conflict("Turn the connection on before a channel uses it.")
	}
	_, err = tx.Exec(ctx, `insert into channel_connections (team_id, channel_id, kind, connection_id) values ($1, $2, $3, $4)
		on conflict (team_id, channel_id, slot) do update set connection_id = excluded.connection_id`, team, channel, c.Kind, id)
	return err
}
