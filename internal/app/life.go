package app

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/bot"
	"lumi/internal/coding/follow"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/opcache"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/trigger"
	"lumi/internal/usage"
)

const (
	crashPause    = time.Minute
	forgetEvery   = time.Hour
	awaitDatabase = 2 * time.Minute
)

const whichDatabase = "(select system_identifier from pg_control_system()) || '/' || (select oid from pg_database where datname = current_database())"

func arrive(ctx context.Context, d *db.DB, log *slog.Logger) error {
	var home, here string
	var stopped bool
	var open []access.Subject
	var events, followed int64
	err := d.Tx(ctx, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, "select home, "+whichDatabase+", stopped from installation for update").Scan(&home, &here, &stopped); err != nil {
			return err
		}
		var err error
		switch {
		case home != "" && home != here:
			if open, err = run.Abandon(ctx, tx); err == nil {
				events, err = bot.Abandon(ctx, tx)
			}
			if err == nil {
				followed, err = follow.Abandon(ctx, tx)
			}
			if err == nil {
				err = trigger.Abandon(ctx, tx, time.Now())
			}
		default:
			err = run.CountCrash(ctx, tx)
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "update installation set home = $1, stopped = false", here)
		return err
	})
	if err != nil {
		return err
	}
	if home != "" && home != here {
		log.Warn("this database is a restored copy; nothing that was open in it is continued, because it may have been finished since", "requests", len(open), "events", events, "merge_requests", followed)
		for _, s := range open {
			log.Warn("request of the backup not continued", "team", s.Team, "channel", s.Channel, "thread", s.Thread, "user", s.User)
		}
	} else if !stopped {
		log.Warn("the process before this one ended without a stop")
	}
	return nil
}

func leave(stopWanted context.Context, d *db.DB, log *slog.Logger) {
	record := func() error {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return d.Tx(ctx, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "update installation set stopped = true"); err != nil {
				return err
			}
			return run.ForgiveCrashes(ctx, tx)
		})
	}
	err := record()
	for began := time.Now(); err != nil && stopWanted.Err() == nil && time.Since(began) < awaitDatabase; err = record() {
		pause(stopWanted, time.Second)
	}
	if err != nil {
		log.Warn("the stop is not recorded; the next start counts it as a crash", "error", err)
	}
}

func keepGoing(ctx context.Context, log *slog.Logger, name string, work func(ctx context.Context)) {
	for ctx.Err() == nil {
		err := crash.Guard(func() error { work(ctx); return nil })
		if err == nil {
			return
		}
		log.Error("work in the background crashed; it starts again in a minute", "work", name, "error", err)
		pause(ctx, crashPause)
	}
}

func forget(ctx context.Context, d *db.DB, ledger *usage.Store, log *slog.Logger) {
	for ctx.Err() == nil {
		for _, err := range []error{bot.Forget(ctx, d, time.Now()), run.Forget(ctx, d, time.Now()), opcache.Forget(ctx, d, time.Now()), settings.ForgetIgnoredBots(ctx, d, time.Now()), ledger.Prune(ctx)} {
			if err != nil && ctx.Err() == nil {
				log.Warn("old data not deleted; the next try is in an hour", "error", err)
			}
		}
		pause(ctx, forgetEvery)
	}
}
