package usage

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

type Group struct {
	Name string
	Keys []string
	key  string
	name string
}

var Groups = []Group{
	{"day", []string{"day"}, "array[to_char(at, 'YYYY-MM-DD')]", "''"},
	{"channel", []string{"teamId", "channelId"}, "array[team_id, channel_id]", "coalesce((select c.name from channels c where c.team_id = x.key[1] and c.channel_id = x.key[2]), '')"},
	{"purpose", []string{"purpose"}, "array[purpose]", "''"},
	{"model", []string{"route", "model"}, "array[route, model]", "''"},
	{"route", []string{"route"}, "array[route]", "''"},
}

func FindGroup(name string) (Group, bool) {
	i := slices.IndexFunc(Groups, func(g Group) bool { return g.Name == name })
	if i < 0 {
		return Group{}, false
	}
	return Groups[i], true
}

type Sums struct {
	Requests    int   `db:"requests"`
	Completed   int   `db:"completed"`
	Failed      int   `db:"failed"`
	Interrupted int   `db:"interrupted"`
	Read        int64 `db:"read"`
	Written     int64 `db:"written"`
	Cost
}

type Entry struct {
	Key  []string `db:"key"`
	Name string   `db:"name"`
	Sums
}

func (e Entry) Label() string {
	if e.Name != "" {
		return "#" + e.Name
	}
	if e.Key[len(e.Key)-1] == "" {
		return "unknown channel"
	}
	return strings.Join(e.Key, "/")
}

const summed = "count(*) as requests, count(*) filter (where outcome = 'completed') as completed, count(*) filter (where outcome = 'failed') as failed, count(*) filter (where outcome = 'interrupted') as interrupted, " + tokens + ", " + costs +
	" from model_requests where at >= $1 and at < $2"

func (s *Store) Ledger(ctx context.Context, r Range, g Group) (total Sums, rows []Entry, err error) {
	err = pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if total, err = db.One[Sums](ctx, tx, "select "+summed, r.From, r.end()); err != nil {
			return err
		}
		order := "x.requests desc, x.key"
		if g.Name == "day" {
			order = "x.key desc"
		}
		rows, err = db.All[Entry](ctx, tx, fmt.Sprintf("select x.*, %s as name from (select %s as key, %s group by 1) x order by %s", g.name, g.key, summed, order), r.From, r.end())
		return err
	})
	return total, rows, err
}

type Kept struct {
	Requests int        `db:"requests"`
	First    *time.Time `db:"first"`
	Last     *time.Time `db:"last"`
}

func (s *Store) Kept(ctx context.Context) (Kept, error) {
	return db.One[Kept](ctx, s.DB, "select count(*) as requests, min(at) as first, max(at) as last from model_requests")
}

const KeptDays = 400

func (s *Store) Prune(ctx context.Context) error {
	tag, err := s.DB.Exec(ctx, "delete from model_requests where at < date_trunc('day', now()) - make_interval(days => $1)", KeptDays)
	if err == nil && tag.RowsAffected() > 0 {
		s.Log.Info("old model requests deleted from the ledger", "requests", tag.RowsAffected(), "kept_days", KeptDays)
	}
	return err
}

func (s *Store) KeepShort(ctx context.Context) {
	for {
		if err := s.Prune(ctx); err != nil && ctx.Err() == nil {
			s.Log.Error("old model requests stay in the ledger", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(24 * time.Hour):
		}
	}
}
