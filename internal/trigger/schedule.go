package trigger

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/settings"
)

type due struct {
	settings.Trigger
	ChannelOn bool `db:"channel_on"`
}

const selectDue = `select t.id, t.team_id, t.channel_id, t.kind, t.name, t.instructions, t.creator, t.enabled, t.cron, t.zone, t.next_run, t.created_at, c.enabled as channel_on
	from triggers t join channels c on c.team_id = t.team_id and c.channel_id = t.channel_id where t.enabled and t.next_run <= $1`

func (s *Scheduler) schedules(ctx context.Context) error {
	now := s.Now()
	all, err := db.All[due](ctx, s.DB, selectDue+" order by t.next_run", now)
	if err != nil {
		return err
	}
	var failed []error
	for _, d := range all {
		if err := s.schedule(ctx, d.ID, now); err != nil {
			failed = append(failed, fmt.Errorf("schedule %s: %w", d.ID, err))
		}
	}
	return errors.Join(failed...)
}

func (s *Scheduler) schedule(ctx context.Context, id string, now time.Time) error {
	conversation := ""
	err := s.DB.Tx(ctx, func(tx pgx.Tx) error {
		d, err := db.One[due](ctx, tx, selectDue+" and t.id = $2 for update of t", now, id)
		if errors.Is(err, db.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		log := s.Log.With("schedule", d.ID, "due", *d.NextRun)
		affords, err := affordable(ctx, tx, d.TeamID, d.ChannelID)
		if err != nil {
			return err
		}
		if late := now.Sub(*d.NextRun) > grace; late || !d.ChannelOn || !affords {
			log.Info("schedule skipped", "late", late, "channel_on", d.ChannelOn, "within_budget", affords)
		} else {
			conversation, _, err = run.Accept(ctx, tx, run.Start{
				Subject:  access.Subject{Team: d.TeamID, Channel: d.ChannelID, User: d.Creator},
				EventKey: fmt.Sprintf("schedule:%s:%d", d.ID, d.NextRun.Unix()), Kind: run.Schedule, Trigger: d.Trigger, InBudget: true,
				Text: fmt.Sprintf("The schedule `%s` (%s) was due at %s; it is now %s. Do this run now.", d.Cron, d.Zone, utc(*d.NextRun), utc(now)),
			})
			if err != nil {
				return err
			}
			log.Info("schedule started", "conversation", conversation)
		}
		next, found, err := following(d.Cron, d.Zone, now)
		if err != nil || !found {
			log.Error("schedule has no next run", "error", err)
			_, err := tx.Exec(ctx, "update triggers set next_run = null where id = $1", d.ID)
			return err
		}
		_, err = tx.Exec(ctx, "update triggers set next_run = $2 where id = $1", d.ID, next)
		return err
	})
	if err == nil && conversation != "" {
		s.Start(conversation)
	}
	return err
}
