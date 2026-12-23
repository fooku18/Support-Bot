package trigger

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/cron"
	"lumi/internal/db"
	"lumi/internal/settings"
)

const (
	grace       = time.Hour
	LookAgain   = 10 * time.Second
	longestWait = time.Minute
	oneCheck    = 30 * time.Second
)

type Scheduler struct {
	DB       *db.DB
	Guard    *access.Guard
	Settings *settings.Store
	Address  string
	Start    func(conversation string)
	Log      *slog.Logger
	Now      func() time.Time
	poked    chan struct{}
}

func New(s Scheduler) *Scheduler {
	s.poked = make(chan struct{}, 1)
	return &s
}

func (s *Scheduler) Poke() {
	select {
	case s.poked <- struct{}{}:
	default:
	}
}

func (s *Scheduler) Run(ctx context.Context) {
	for ctx.Err() == nil {
		wait, err := s.Pass(ctx)
		if err != nil && ctx.Err() == nil {
			s.Log.Error("what is due has not started; trying again", "error", err)
			wait = LookAgain
		}
		select {
		case <-ctx.Done():
		case <-s.poked:
		case <-time.After(max(wait, 0)):
		}
	}
}

func (s *Scheduler) Pass(ctx context.Context) (wait time.Duration, err error) {
	err = errors.Join(s.schedules(ctx), s.webhooks(ctx))
	later, failed := s.followups(ctx)
	if err := errors.Join(err, failed); err != nil {
		return 0, err
	}
	if later {
		return LookAgain, nil
	}
	var next *time.Time
	if err := s.DB.QueryRow(ctx, "select min(at) from (select due_at as at from followups union all select next_run from triggers where enabled) as due").Scan(&next); err != nil {
		return 0, err
	}
	if next == nil {
		return longestWait, nil
	}
	return min(next.Sub(s.Now()), longestWait), nil
}

func affordable(ctx context.Context, tx pgx.Tx, team, channel string) (bool, error) {
	err := settings.WithinBudget(ctx, tx, team, channel)
	if _, over := errors.AsType[*settings.UsedUp](err); over {
		return false, nil
	}
	return err == nil, err
}

func following(pattern, zone string, now time.Time) (time.Time, bool, error) {
	schedule, err := cron.Parse(pattern, zone)
	if err != nil {
		return time.Time{}, false, fmt.Errorf("the stored times %q (%s): %w", pattern, zone, err)
	}
	next, found := schedule.Next(now)
	return next, found, nil
}
