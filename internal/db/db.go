package db

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type DB struct {
	*pgxpool.Pool
	unstored atomic.Int32
}

type Querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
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

func CheckURL(url string) error {
	_, err := parseURL(url)
	return err
}

const encoded = "its user or password has a character that means something else in an address: write @ as %40, : as %3A, / as %2F and % as %25"

func parseURL(raw string) (*pgxpool.Config, error) {
	config, err := pgxpool.ParseConfig(raw)
	if err == nil && config.ConnConfig.Database != "" && !strings.ContainsAny(config.ConnConfig.Database, "@/") {
		return config, nil
	}
	problem := "check its port and the settings behind the question mark, such as sslmode"
	_, wrong := url.Parse(raw)
	file, unread := errors.AsType[*fs.PathError](err)
	switch {
	case unread:
		problem = "the file " + file.Path + " that it names cannot be read"
	case !strings.HasPrefix(raw, "postgres://") && !strings.HasPrefix(raw, "postgresql://"):
		problem = "it has to begin with postgres://"
	case err == nil && config.ConnConfig.Database == "":
		problem = "it names no database"
	case err == nil, wrong != nil:
		problem = encoded
	}
	return nil, errors.New("DATABASE_URL is not valid: " + problem + ". It has the form postgres://<user>:<password>@<host>:5432/<name>")
}

const noticeLostClients = "set tcp_keepalives_idle = 30; set tcp_keepalives_interval = 10; set tcp_keepalives_count = 3"

func Open(ctx context.Context, url string) (*DB, error) {
	config, err := parseURL(url)
	if err != nil {
		return nil, err
	}
	config.MaxConns = 32
	config.PingTimeout = answersWithin
	config.ConnConfig.ConnectTimeout = answersWithin
	config.ConnConfig.RuntimeParams["application_name"] = "lumi"
	config.ConnConfig.RuntimeParams["timezone"] = "UTC"
	config.ConnConfig.AfterConnect = func(ctx context.Context, conn *pgconn.PgConn) error {
		return conn.Exec(ctx, noticeLostClients).Close()
	}
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, err
	}
	return &DB{Pool: pool}, nil
}

func (d *DB) Tx(ctx context.Context, f func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, d.Pool, f)
}

func (d *DB) Silent(ctx context.Context) bool {
	limited, cancel := context.WithTimeout(ctx, answersWithin)
	defer cancel()
	err := d.Ping(limited)
	return err != nil && (limited.Err() != nil || pgconn.Timeout(err)) && ctx.Err() == nil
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

func Strings(ctx context.Context, q Querier, sql string, args ...any) ([]string, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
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

func Unused(ctx context.Context, tx pgx.Tx) (free bool, err error) {
	err = tx.QueryRow(ctx, "select pg_try_advisory_xact_lock($1)", leaderKey).Scan(&free)
	return free, err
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
