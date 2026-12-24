package db

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
)

const (
	noConnection = "08"
	conflict     = "23"
	rolledBack   = "40"
	shutDown     = "57P"
)

func full(err error) bool {
	e, ok := errors.AsType[*pgconn.PgError](err)
	return ok && !Refuses(err) && !slices.ContainsFunc([]string{noConnection, conflict, rolledBack, shutDown}, func(class string) bool { return strings.HasPrefix(e.Code, class) })
}

func (d *DB) Insist(ctx context.Context, write func() error, wait func(err error)) error {
	err := write()
	if !full(err) {
		return err
	}
	d.unstored.Add(1)
	defer d.unstored.Add(-1)
	for full(err) && ctx.Err() == nil {
		wait(err)
		err = write()
	}
	return err
}

func (d *DB) Stores() bool { return d.unstored.Load() == 0 }
