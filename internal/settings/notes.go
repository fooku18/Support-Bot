package settings

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const (
	mostNotes     = 50
	noteLength    = 1000
	longestMemory = 12_000
)

type Note struct {
	ID          int       `db:"id"`
	Text        string    `db:"text"`
	ConfirmedBy string    `db:"confirmed_by"`
	ConfirmedAt time.Time `db:"confirmed_at"`
	ThreadTS    string    `db:"thread_ts"`
	SourceTS    string    `db:"source_ts"`
}

func Notes(ctx context.Context, q db.Querier, team, channel string) ([]Note, error) {
	return db.All[Note](ctx, q, "select id, text, confirmed_by, confirmed_at, thread_ts, source_ts from channel_notes where team_id = $1 and channel_id = $2 order by id", team, channel)
}

func (s *Store) Notes(ctx context.Context, team, channel string) ([]Note, error) {
	return Notes(ctx, s.db, team, channel)
}

func Memory(ctx context.Context, q db.Querier, team, channel string) (string, error) {
	notes, err := Notes(ctx, q, team, channel)
	if err != nil || len(notes) == 0 {
		return "", err
	}
	type entry struct {
		ID        int    `json:"id"`
		Text      string `json:"text"`
		ChannelID string `json:"channelId"`
		ThreadTS  string `json:"threadTs"`
		MessageTS string `json:"messageTs"`
	}
	entries := make([]entry, len(notes))
	for i, n := range notes {
		entries[i] = entry{n.ID, n.Text, channel, n.ThreadTS, n.SourceTS}
	}
	withoutTags, err := json.Marshal(entries)
	return string(withoutTags), err
}

type NoteChange struct {
	Team, Channel, User string
	Thread, Source      string
	Text                string
}

func (c NoteChange) record(ctx context.Context, tx pgx.Tx, action string, id int) error {
	return Record(ctx, tx, "slack:"+c.Team+"/"+c.User, action, target(c.Team, c.Channel), map[string]any{"note": id, "characters": utf8.RuneCountInString(c.Text)})
}

func lockNotes(ctx context.Context, tx pgx.Tx, c NoteChange) (next int, notes []Note, err error) {
	err = tx.QueryRow(ctx, "select next_note from channels where team_id = $1 and channel_id = $2 for update", c.Team, c.Channel).Scan(&next)
	if errors.Is(err, db.ErrNotFound) {
		return 0, nil, unknown("channel")
	}
	if err != nil {
		return 0, nil, err
	}
	notes, err = Notes(ctx, tx, c.Team, c.Channel)
	return next, notes, err
}

func (c NoteChange) check(others []Note) error {
	n := utf8.RuneCountInString(c.Text)
	if strings.TrimSpace(c.Text) == "" || n > noteLength || control.MatchString(c.Text) {
		return invalid("A note must contain 1–1,000 characters and no control characters except tab and newline.")
	}
	for _, o := range others {
		n += utf8.RuneCountInString(o.Text)
	}
	if len(others) >= mostNotes || n > longestMemory {
		return invalid("Memory limit exceeded: 50 notes, 12,000 characters. Delete or shorten a note first.")
	}
	return nil
}

func (c NoteChange) save(ctx context.Context, tx pgx.Tx, id int) error {
	_, err := tx.Exec(ctx, `insert into channel_notes (team_id, channel_id, id, text, created_by, confirmed_by, confirmed_at, thread_ts, source_ts) values ($1, $2, $3, $4, $5, $5, now(), $6, $7)
		on conflict (team_id, channel_id, id) do update set text = excluded.text, confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at, thread_ts = excluded.thread_ts, source_ts = excluded.source_ts`,
		c.Team, c.Channel, id, c.Text, c.User, c.Thread, c.Source)
	return err
}

func Remember(ctx context.Context, tx pgx.Tx, c NoteChange) (id int, err error) {
	id, notes, err := lockNotes(ctx, tx, c)
	if err != nil {
		return 0, err
	}
	if err := c.check(notes); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, "update channels set next_note = next_note + 1 where team_id = $1 and channel_id = $2", c.Team, c.Channel); err != nil {
		return 0, err
	}
	if err := c.save(ctx, tx, id); err != nil {
		return 0, err
	}
	return id, c.record(ctx, tx, "memory.remember", id)
}

func ReplaceNote(ctx context.Context, tx pgx.Tx, id int, c NoteChange) error {
	_, notes, err := lockNotes(ctx, tx, c)
	if err != nil {
		return err
	}
	at := slices.IndexFunc(notes, func(n Note) bool { return n.ID == id })
	if at < 0 {
		return invalid("No active note #%d.", id)
	}
	if notes[at].Text == c.Text {
		return invalid("Note #%d unchanged.", id)
	}
	if err := c.check(slices.Delete(notes, at, at+1)); err != nil {
		return err
	}
	if err := c.save(ctx, tx, id); err != nil {
		return err
	}
	return c.record(ctx, tx, "memory.replace", id)
}

func DeleteNote(ctx context.Context, tx pgx.Tx, id int, c NoteChange) error {
	tag, err := tx.Exec(ctx, "delete from channel_notes where team_id = $1 and channel_id = $2 and id = $3", c.Team, c.Channel, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return invalid("No active note #%d.", id)
	}
	return c.record(ctx, tx, "memory.delete", id)
}
