package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/redact"
	"lumi/internal/secretbox"
)

type Store struct {
	db         *db.DB
	box        *secretbox.Box
	KnownModel func(key string) bool
	Now        func() time.Time
	Timed      func()
}

func New(d *db.DB, box *secretbox.Box) *Store {
	return &Store{db: d, box: box, Now: time.Now, Timed: func() {}}
}

type Invalid struct{ Text string }

func (e *Invalid) Error() string { return e.Text }

func invalid(format string, args ...any) error { return &Invalid{fmt.Sprintf(format, args...)} }

type Conflict struct{ Text string }

func (e *Conflict) Error() string { return e.Text }

func conflict(format string, args ...any) error { return &Conflict{fmt.Sprintf(format, args...)} }

func unknown(what string) error { return fmt.Errorf("unknown %s: %w", what, db.ErrNotFound) }

type Change struct {
	ID     int64           `db:"id"`
	At     time.Time       `db:"at"`
	Actor  string          `db:"actor"`
	Action string          `db:"action"`
	Target string          `db:"target"`
	Detail json.RawMessage `db:"detail"`
}

func (s *Store) Changes(ctx context.Context, most int) ([]Change, error) {
	return s.changes(ctx, most, "")
}

func (s *Store) ChangesForMembers(ctx context.Context, most int) ([]Change, error) {
	return s.changes(ctx, most, "/"+DirectID)
}

func (s *Store) changes(ctx context.Context, most int, hidden string) ([]Change, error) {
	return db.All[Change](ctx, s.db, "select id, at, actor, action, target, detail from audit where $2 = '' or target !~ ('^[A-Z0-9]+' || $2 || '$') order by id desc limit $1", most, hidden)
}

func Record(ctx context.Context, tx pgx.Tx, actor, action, target string, detail map[string]any) error {
	if detail == nil {
		detail = map[string]any{}
	}
	raw, err := json.Marshal(detail)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "insert into audit (actor, action, target, detail) values ($1, $2, $3, $4)", actor, action, target, redact.Text(string(raw)))
	return err
}

var errUnchanged = errors.New("nothing changed")

func (s *Store) change(ctx context.Context, do func(tx pgx.Tx) error) (bool, error) {
	err := s.db.Tx(ctx, do)
	if errors.Is(err, errUnchanged) {
		return false, nil
	}
	return err == nil, err
}

func difference(was, now any) map[string]any {
	before, after := fields(was), fields(now)
	out := map[string]any{}
	for name := range union(before, after) {
		if !reflect.DeepEqual(before[name], after[name]) {
			out[name] = map[string]any{"from": before[name], "to": after[name]}
		}
	}
	return out
}

func fields(v any) map[string]any {
	raw, _ := json.Marshal(v)
	var out map[string]any
	json.Unmarshal(raw, &out)
	return out
}
