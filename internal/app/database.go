package app

import (
	"context"
	"fmt"
	"log/slog"
	"strings"

	"lumi/internal/db"
)

func usable(ctx context.Context, d *db.DB, log *slog.Logger) error {
	pending, err := d.Pending(ctx)
	if err != nil {
		return fmt.Errorf("the database does not answer; check DATABASE_URL and that PostgreSQL runs: %w", err)
	}
	if len(pending) > 0 {
		return fmt.Errorf("the database lacks %s; run `lumi migrate` first", strings.Join(pending, ", "))
	}
	newer, err := d.Newer(ctx)
	if len(newer) > 0 {
		log.Warn("a newer version has migrated the database; this one goes on with what it knows", "migrations", newer)
	}
	return err
}
