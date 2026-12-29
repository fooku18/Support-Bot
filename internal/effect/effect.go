package effect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"lumi/internal/db"
)

const surelyAbsent = time.Minute

type State string

const (
	Done      State = "done"
	Uncertain State = "uncertain"
)

type Outcome struct {
	State  State
	Result json.RawMessage
	Reused bool
}

type refused struct{ error }

func (r refused) Unwrap() error { return r.error }

func NotDone(err error) error { return refused{err} }

type Effect struct {
	Key      string
	Do       func(ctx context.Context) (any, error)
	Look     func(ctx context.Context) (found any, complete bool, err error)
	Harmless bool
}

type Store struct {
	db  *db.DB
	now func() time.Time
}

func New(d *db.DB, now func() time.Time) *Store { return &Store{d, now} }

type row struct {
	State   string          `db:"state"`
	Result  json.RawMessage `db:"result"`
	EndedAt time.Time       `db:"ended_at"`
}

func (s *Store) Once(ctx context.Context, e Effect) (Outcome, error) {
	tag, err := s.db.Exec(ctx, "insert into effects (key, state) values ($1, 'started') on conflict do nothing", e.Key)
	if err != nil {
		return Outcome{}, err
	}
	if tag.RowsAffected() == 1 {
		return s.do(ctx, e)
	}
	unsure := Outcome{State: Uncertain}
	known, err := s.known(ctx, e.Key)
	switch {
	case err != nil:
		return unsure, err
	case known.State == string(Done):
		return Outcome{State: Done, Result: known.Result, Reused: true}, nil
	case e.Harmless:
		return s.again(ctx, e)
	case e.Look == nil:
		return unsure, nil
	}
	found, complete, err := e.Look(ctx)
	switch {
	case err != nil:
		return unsure, fmt.Errorf("look for the outcome of %s: %w", e.Key, err)
	case found != nil:
		out, err := s.settle(ctx, e.Key, Done, found)
		out.Reused = true
		return out, err
	case complete && s.now().Sub(known.EndedAt) > surelyAbsent:
		return s.again(ctx, e)
	}
	return unsure, nil
}

func (s *Store) Recall(ctx context.Context, key string) (out Outcome, begun bool, err error) {
	known, err := s.known(ctx, key)
	if errors.Is(err, db.ErrNotFound) {
		return Outcome{}, false, nil
	}
	if err != nil {
		return Outcome{}, false, err
	}
	if known.State == string(Done) {
		return Outcome{State: Done, Result: known.Result, Reused: true}, true, nil
	}
	return Outcome{State: Uncertain}, true, nil
}

func (s *Store) known(ctx context.Context, key string) (row, error) {
	if _, err := s.db.Exec(ctx, "update effects set state = 'uncertain', ended_at = now() where key = $1 and state = 'started'", key); err != nil {
		return row{}, err
	}
	return db.One[row](ctx, s.db, "select state, result, ended_at from effects where key = $1", key)
}

func (s *Store) again(ctx context.Context, e Effect) (Outcome, error) {
	if _, err := s.db.Exec(ctx, "update effects set state = 'started', started_at = now() where key = $1", e.Key); err != nil {
		return Outcome{State: Uncertain}, err
	}
	return s.do(ctx, e)
}

func (s *Store) do(ctx context.Context, e Effect) (Outcome, error) {
	result, err := e.Do(ctx)
	if err == nil {
		return s.settle(ctx, e.Key, Done, result)
	}
	store := context.WithoutCancel(ctx)
	if _, ok := errors.AsType[refused](err); ok {
		if _, dberr := s.db.Exec(store, "delete from effects where key = $1", e.Key); dberr != nil {
			return Outcome{}, errors.Join(err, dberr)
		}
		return Outcome{}, err
	}
	out, dberr := s.settle(store, e.Key, Uncertain, nil)
	return out, errors.Join(err, dberr)
}

func (s *Store) settle(ctx context.Context, key string, state State, result any) (Outcome, error) {
	raw, err := json.Marshal(result)
	if err != nil {
		return Outcome{}, err
	}
	_, err = s.db.Exec(context.WithoutCancel(ctx), "update effects set state = $2, result = $3, ended_at = now() where key = $1", key, string(state), raw)
	return Outcome{State: state, Result: raw}, err
}

func (s *Store) Begun(ctx context.Context, prefix string) ([]string, error) {
	return db.Strings(ctx, s.db, "select key from effects where starts_with(key, $1) order by started_at, key", prefix)
}
