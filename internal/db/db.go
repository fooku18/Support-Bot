package db

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type DB struct {
	*pgxpool.Pool
}

type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

var ErrNotFound = pgx.ErrNoRows

const (
	badData     = "22"
	brokenCheck = "23514"
	beyondLimit = "54"
)

func Refuses(err error) bool {
	e, ok := errors.AsType[*pgconn.PgError](err)
	return ok && (e.Code == brokenCheck || strings.HasPrefix(e.Code, badData) || strings.HasPrefix(e.Code, beyondLimit))
}

const answersWithin = 5 * time.Second

func Taken(err error, index string) bool {
	refused, ok := errors.AsType[*pgconn.PgError](err)
	return ok && refused.Code == "23505" && refused.ConstraintName == index
}

func Open(ctx context.Context, url string) (*DB, error) {
	config, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("the database URL is not valid; expected postgres://user:password@host:5432/name")
	}
	config.MaxConns = 32
	config.PingTimeout = answersWithin
	config.ConnConfig.ConnectTimeout = answersWithin
	config.ConnConfig.RuntimeParams["application_name"] = "lumi"
	config.ConnConfig.RuntimeParams["timezone"] = "UTC"
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, err
	}
	return &DB{pool}, nil
}

func (d *DB) Tx(ctx context.Context, f func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, d.Pool, f)
}

func (d *DB) Silent(ctx context.Context) bool {
	limited, cancel := context.WithTimeout(ctx, answersWithin)
	defer cancel()
	return d.Ping(limited) != nil && limited.Err() != nil && ctx.Err() == nil
}

func One[T any](ctx context.Context, q Querier, sql string, args ...any) (T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		var none T
		return none, err
	}
	return pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[T])
}

func All[T any](ctx context.Context, q Querier, sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByName[T])
}

const leaderKey = 0x4c756d69

type Leader struct {
	conn *pgx.Conn
}

func (d *DB) Lead(ctx context.Context, waiting func()) (*Leader, error) {
	conn, err := pgx.ConnectConfig(ctx, d.Config().ConnConfig)
	if err != nil {
		return nil, fmt.Errorf("connect to the database: %w", err)
	}
	told := false
	for {
		var got bool
		if err := conn.QueryRow(ctx, "select pg_try_advisory_lock($1)", leaderKey).Scan(&got); err != nil {
			conn.Close(context.WithoutCancel(ctx))
			return nil, err
		}
		if got {
			return &Leader{conn}, nil
		}
		if !told {
			waiting()
			told = true
		}
		select {
		case <-ctx.Done():
			conn.Close(context.WithoutCancel(ctx))
			return nil, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func (l *Leader) Lost(ctx context.Context) error {
	for {
		check, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := l.conn.Ping(check)
		cancel()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return fmt.Errorf("lost the lock that makes this the only working process: %w", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(5 * time.Second):
		}
	}
}

func (l *Leader) Release() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	l.conn.Close(ctx)
}
