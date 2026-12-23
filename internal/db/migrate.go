package db

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	longestLock = 10 * time.Second
	lockTimeout = "55P03"
)

//go:embed migrations/*.sql
var migrations embed.FS

type migration struct {
	Name, SQL string
}

func list() ([]migration, error) {
	files, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	slices.Sort(files)
	out := make([]migration, 0, len(files))
	for _, f := range files {
		sql, err := migrations.ReadFile(f)
		if err != nil {
			return nil, err
		}
		out = append(out, migration{strings.TrimSuffix(strings.TrimPrefix(f, "migrations/"), ".sql"), string(sql)})
	}
	return out, nil
}

func Fingerprint() (string, error) {
	all, err := list()
	if err != nil {
		return "", err
	}
	h := sha256.New()
	for _, m := range all {
		fmt.Fprintf(h, "%s\n%s\n", m.Name, m.SQL)
	}
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func (d *DB) Migrate(ctx context.Context) ([]string, error) {
	all, err := list()
	if err != nil {
		return nil, err
	}
	var applied []string
	err = d.Tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", leaderKey+1); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, fmt.Sprintf("set local lock_timeout = %d", longestLock.Milliseconds())); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())"); err != nil {
			return err
		}
		done, err := names(ctx, tx)
		if err != nil {
			return err
		}
		for _, m := range all {
			if slices.Contains(done, m.Name) {
				continue
			}
			if _, err := tx.Exec(ctx, m.SQL); err != nil {
				if refused, ok := errors.AsType[*pgconn.PgError](err); ok && refused.Code == lockTimeout {
					return fmt.Errorf("migration %s waited %s for a table that is in use; nothing was changed, so run it again: %w", m.Name, longestLock, err)
				}
				return fmt.Errorf("migration %s: %w", m.Name, err)
			}
			if _, err := tx.Exec(ctx, "insert into schema_migrations (name) values ($1)", m.Name); err != nil {
				return err
			}
			applied = append(applied, m.Name)
		}
		return nil
	})
	return applied, err
}

func (d *DB) Pending(ctx context.Context) ([]string, error) {
	all, err := list()
	if err != nil {
		return nil, err
	}
	var exists bool
	if err := d.QueryRow(ctx, "select to_regclass('schema_migrations') is not null").Scan(&exists); err != nil {
		return nil, err
	}
	var done []string
	if exists {
		if done, err = names(ctx, d); err != nil {
			return nil, err
		}
	}
	var pending []string
	for _, m := range all {
		if !slices.Contains(done, m.Name) {
			pending = append(pending, m.Name)
		}
	}
	return pending, nil
}

func (d *DB) Newer(ctx context.Context) ([]string, error) {
	all, err := list()
	if err != nil {
		return nil, err
	}
	done, err := names(ctx, d)
	return slices.DeleteFunc(done, func(name string) bool {
		return slices.ContainsFunc(all, func(m migration) bool { return m.Name == name })
	}), err
}

func names(ctx context.Context, q Querier) ([]string, error) {
	rows, err := q.Query(ctx, "select name from schema_migrations order by name")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
