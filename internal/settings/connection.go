package settings

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/redact"
)

type Connection struct {
	ID        string          `db:"id"`
	TeamID    string          `db:"team_id"`
	Kind      string          `db:"kind"`
	Label     string          `db:"label"`
	Note      string          `db:"note"`
	Settings  json.RawMessage `db:"settings"`
	Version   int             `db:"version"`
	Enabled   bool            `db:"enabled"`
	Problem   string          `db:"problem"`
	Warning   string          `db:"warning"`
	CheckedAt *time.Time      `db:"checked_at"`
	CreatedAt time.Time       `db:"created_at"`
	UsedAt    *time.Time      `db:"used_at"`
	UsedIn    string          `db:"used_in"`
	Channels  []string        `db:"channels"`
	sealed    []byte
}

type connectionRow struct {
	Connection
	Sealed []byte `db:"credential"`
}

func (c Connection) Read(into any) error { return json.Unmarshal(c.Settings, into) }

func (c Connection) Called(title string) string {
	if c.Kind == Remote {
		return title + " " + c.Label
	}
	return title
}

func (c Connection) HasCredential() bool { return len(c.sealed) > 0 }

const connectionColumns = `c.id, c.team_id, c.kind, c.label, c.note, c.settings, c.version, c.enabled, c.problem, c.warning, c.checked_at, c.created_at, c.used_at, c.used_in, c.credential,
	array(select a.channel_id from channel_connections a where a.connection_id = c.id order by a.channel_id) as channels`

func connections(ctx context.Context, q db.Querier, sql string, args ...any) ([]Connection, error) {
	rows, err := db.All[connectionRow](ctx, q, sql, args...)
	if err != nil {
		return nil, err
	}
	out := make([]Connection, 0, len(rows))
	for _, r := range rows {
		r.sealed = r.Sealed
		out = append(out, r.Connection)
	}
	return out, nil
}

func connection(ctx context.Context, q db.Querier, lock, team, id string) (Connection, error) {
	list, err := connections(ctx, q, "select "+connectionColumns+" from connections c where c.team_id = $1 and c.id = $2"+lock, team, id)
	if err == nil && len(list) == 0 {
		err = unknown("connection")
	}
	if err != nil {
		return Connection{}, err
	}
	return list[0], nil
}

func (s *Store) Connection(ctx context.Context, team, id string) (Connection, error) {
	return connection(ctx, s.db, "", team, id)
}

func (s *Store) Connections(ctx context.Context, team string) ([]Connection, error) {
	return connections(ctx, s.db, "select "+connectionColumns+" from connections c where c.team_id = $1 order by c.kind, c.label, c.id", team)
}

func (s *Store) EnabledConnections(ctx context.Context) ([]Connection, error) {
	return connections(ctx, s.db, "select "+connectionColumns+" from connections c where c.enabled order by c.id")
}

func (s *Store) Assigned(ctx context.Context, team, channel string) ([]Connection, error) {
	return connections(ctx, s.db, "select "+connectionColumns+` from connections c join channel_connections used on used.connection_id = c.id
		where used.team_id = $1 and used.channel_id = $2 order by c.kind, c.label, c.id`, team, channel)
}

func (s *Store) UsableIn(ctx context.Context, team, channel, run string) ([]Connection, error) {
	return connections(ctx, s.db, `with usable as (
			select c.*, used.slot from connections c join channel_connections used on used.connection_id = c.id
			where used.team_id = $1 and used.channel_id = $2 and c.enabled
		), fixed as (
			insert into run_connections (run_id, kind, connection_id, settings) select $3::uuid, kind, id, settings from usable on conflict do nothing
		)
		select `+connectionColumns+` from usable c left join run_connections r on r.run_id = $3::uuid and r.slot = c.slot
		where r.connection_id is null or r.connection_id = c.id and r.settings = c.settings order by c.kind, c.id`, team, channel, run)
}

func (s *Store) Open(c Connection) (Credential, error) {
	out := Credential{}
	if len(c.sealed) == 0 {
		return out, nil
	}
	plain, err := s.box.Open(c.sealed, c.ID)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(plain), &out); err != nil {
		return nil, errors.New("the stored credential is damaged; enter it again")
	}
	for _, value := range out {
		redact.Hold(value)
	}
	return out, nil
}

func (s *Store) seal(id string, c Credential) []byte {
	if len(c) == 0 {
		return nil
	}
	for _, value := range c {
		redact.Hold(value)
	}
	raw, _ := json.Marshal(c)
	return s.box.Seal(string(raw), id)
}

func (s *Store) HoldCredentials(ctx context.Context) error {
	workspaces, err := s.Workspaces(ctx)
	if err != nil {
		return err
	}
	opened, closed := 0, 0
	count := func(found bool, err error) {
		if errors.Is(err, db.ErrNotFound) {
			return
		}
		if err != nil {
			closed++
		} else if found {
			opened++
		}
	}
	for _, w := range workspaces {
		token, err := s.BotToken(ctx, w.TeamID)
		count(token != "", err)
	}
	all, err := connections(ctx, s.db, "select "+connectionColumns+" from connections c")
	if err != nil {
		return err
	}
	for _, c := range all {
		held, err := s.Open(c)
		count(len(held) > 0, err)
	}
	if closed > 0 && opened == 0 {
		return errors.New("ENCRYPTION_KEY opens none of the stored credentials, so it is not the key they were stored with; set that one again")
	}
	return nil
}

type Edit struct {
	Label      *string
	Note       *string
	Enabled    *bool
	Settings   map[string]any
	Credential Credential
}

const (
	longestLabel = 64
	longestNote  = 500
)

func (e Edit) texts(c *Connection) error {
	if e.Label != nil {
		c.Label = strings.TrimSpace(*e.Label)
	}
	if n := utf8.RuneCountInString(c.Label); n == 0 || n > longestLabel || control.MatchString(c.Label) {
		return invalid("The label must have 1 to %d printable characters.", longestLabel)
	}
	if e.Note != nil {
		c.Note = strings.Join(strings.Fields(*e.Note), " ")
	}
	if utf8.RuneCountInString(c.Note) > longestNote || control.MatchString(c.Note) {
		return invalid("The note must have at most %d printable characters.", longestNote)
	}
	if e.Enabled != nil {
		c.Enabled = *e.Enabled
	}
	return nil
}

func (s *Store) SaveConnection(ctx context.Context, actor, team, id string, kind Kind, e Edit) (Connection, error) {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		saved, err := s.saveConnection(ctx, tx, actor, team, id, kind, e)
		id = saved
		return err
	})
	if err != nil {
		return Connection{}, err
	}
	return s.Connection(ctx, team, id)
}

func (s *Store) saveConnection(ctx context.Context, tx pgx.Tx, actor, team, id string, kind Kind, e Edit) (string, error) {
	fresh := id == ""
	was := Connection{TeamID: team, Kind: kind.Name, Enabled: true, Settings: json.RawMessage("{}")}
	if fresh {
		var paired bool
		if err := tx.QueryRow(ctx, "select exists (select 1 from workspaces where team_id = $1)", team).Scan(&paired); err != nil {
			return id, err
		}
		if !paired {
			return id, unknown("workspace")
		}
		random := make([]byte, 8)
		rand.Read(random)
		id = "con_" + hex.EncodeToString(random)
	} else {
		var err error
		if was, err = connection(ctx, tx, " for update of c", team, id); err != nil {
			return id, err
		}
		if was.Kind != kind.Name {
			return id, invalid("This is a connection of the kind %s.", was.Kind)
		}
	}
	now := was
	if err := e.texts(&now); err != nil {
		return id, err
	}
	stored := map[string]any{}
	if err := was.Read(&stored); err != nil {
		return id, err
	}
	held, _ := s.Open(was)
	settings, credential, err := kind.merge(stored, held, e, fresh)
	if err != nil {
		return id, err
	}
	sealed := was.sealed
	if !maps.Equal(held, credential) {
		sealed = s.seal(id, credential)
	}
	if now.Settings, err = json.Marshal(settings); err != nil {
		return id, err
	}
	changed := changedNames(was, now, stored, settings, held, credential)
	if !fresh && len(changed) == 0 {
		return id, errUnchanged
	}
	action := "tool.update"
	if fresh {
		action = "tool.create"
		_, err = tx.Exec(ctx, "insert into connections (id, team_id, kind, label, note, settings, credential, enabled) values ($1, $2, $3, $4, $5, $6, $7, $8)",
			id, team, kind.Name, now.Label, now.Note, now.Settings, sealed, now.Enabled)
	} else if bytes.Equal(fieldsOf(stored), fieldsOf(settings)) && maps.Equal(held, credential) {
		_, err = tx.Exec(ctx, "update connections set label = $2, note = $3, enabled = $4 where id = $1", id, now.Label, now.Note, now.Enabled)
	} else {
		_, err = tx.Exec(ctx, `update connections set label = $2, note = $3, enabled = $4, settings = $5, credential = $6,
				version = version + 1, problem = '', warning = '', checked_at = null where id = $1`, id, now.Label, now.Note, now.Enabled, now.Settings, sealed)
	}
	if db.Taken(err, "connections_by_slug") {
		return id, conflict("This workspace already has an MCP server with the slug %q.", settings["slug"])
	}
	if err == nil && kind.Name == Remote {
		err = follow(ctx, tx, id, fresh, stored, settings)
	}
	if err != nil {
		return id, err
	}
	return id, Record(ctx, tx, actor, action, id, map[string]any{"workspace": team, "kind": kind.Name, "label": now.Label, "enabled": now.Enabled, "changed": changed, "settings": difference(stored, settings)})
}

func fieldsOf(settings map[string]any) []byte {
	raw, _ := json.Marshal(settings)
	return raw
}

func changedNames(was, now Connection, stored, settings map[string]any, held, credential Credential) []string {
	out := []string{}
	for name, differs := range map[string]bool{"label": was.Label != now.Label, "note": was.Note != now.Note, "enabled": was.Enabled != now.Enabled} {
		if differs {
			out = append(out, name)
		}
	}
	for name := range union(stored, settings) {
		a, _ := json.Marshal(stored[name])
		b, _ := json.Marshal(settings[name])
		if !bytes.Equal(a, b) {
			out = append(out, name)
		}
	}
	for name := range union(held, credential) {
		if held[name] != credential[name] {
			out = append(out, name)
		}
	}
	slices.Sort(out)
	return out
}

func union[V any](a, b map[string]V) map[string]V {
	out := maps.Clone(a)
	if out == nil {
		out = map[string]V{}
	}
	maps.Copy(out, b)
	return out
}

func (s *Store) DeleteConnection(ctx context.Context, actor, team, id string) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		c, err := connection(ctx, tx, " for update of c", team, id)
		if err != nil {
			return err
		}
		if len(c.Channels) > 0 {
			names, err := channelNames(ctx, tx, team, c.Channels)
			if err != nil {
				return err
			}
			return conflict("%s still use%s this connection. Take it out of the channel's tools first.", names, map[bool]string{true: "s"}[len(c.Channels) == 1])
		}
		if _, err := tx.Exec(ctx, "delete from connections where id = $1", id); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "tool.delete", id, map[string]any{"workspace": team, "kind": c.Kind, "label": c.Label})
	})
	return err
}

func channelNames(ctx context.Context, tx pgx.Tx, team string, ids []string) (string, error) {
	rows, err := tx.Query(ctx, "select coalesce('#' || nullif(name, ''), channel_id) from channels where team_id = $1 and channel_id = any($2) order by name, channel_id", team, ids)
	if err != nil {
		return "", err
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	return strings.Join(names, ", "), err
}

const longestProblem = 200

func (s *Store) RecordCheck(ctx context.Context, c Connection, problem string) error {
	return s.recordCheck(ctx, c, problem, "")
}

func (s *Store) RecordWarning(ctx context.Context, c Connection, warning string) error {
	return s.recordCheck(ctx, c, "", warning)
}

func (s *Store) recordCheck(ctx context.Context, c Connection, problem, warning string) error {
	_, err := s.db.Exec(ctx, "update connections set problem = $3, warning = $4, checked_at = now() where id = $1 and version = $2", c.ID, c.Version, shown(problem), shown(warning))
	return err
}

func (s *Store) NoteUse(ctx context.Context, log *slog.Logger, connection, channel string) {
	if _, err := s.db.Exec(ctx, "update connections set used_at = $3, used_in = $2 where id = $1 and (used_at is distinct from $3 or used_in <> $2)", connection, channel, s.Now().Truncate(time.Minute)); err != nil {
		log.Warn("use of a connection not stored", "connection", connection, "error", err)
	}
}

func shown(problem string) string {
	problem = strings.Join(strings.Fields(redact.Secrets(problem)), " ")
	if text := []rune(problem); len(text) > longestProblem {
		return string(text[:longestProblem-1]) + "…"
	}
	return problem
}
