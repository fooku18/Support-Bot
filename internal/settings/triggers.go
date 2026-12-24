package settings

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/cron"
	"lumi/internal/db"
)

const (
	Schedule = "schedule"
	Webhook  = "webhook"
)

const (
	LongestName   = 80
	LongestCron   = 100
	LongestZone   = 64
	mostSchedules = 10
	checkedRuns   = 50
	closestRuns   = time.Hour
)

type Trigger struct {
	ID           string     `db:"id"`
	TeamID       string     `db:"team_id"`
	ChannelID    string     `db:"channel_id"`
	Kind         string     `db:"kind"`
	Name         string     `db:"name"`
	Instructions string     `db:"instructions"`
	Creator      string     `db:"creator"`
	Enabled      bool       `db:"enabled"`
	Cron         string     `db:"cron"`
	Zone         string     `db:"zone"`
	NextRun      *time.Time `db:"next_run"`
	CreatedAt    time.Time  `db:"created_at"`
	Secret       string     `db:"-"`
}

const selectTriggers = "select t.id, t.team_id, t.channel_id, t.kind, t.name, t.instructions, t.creator, t.enabled, t.cron, t.zone, t.next_run, t.created_at from triggers t"

const HookPath = "/hooks/channel/"

func (t Trigger) Path() string { return HookPath + t.ID + "." + t.Secret }

func hash(secret string) []byte {
	sum := sha256.Sum256([]byte(secret))
	return sum[:]
}

func Hook(ctx context.Context, q db.Querier, id, secret string) (Trigger, error) {
	return db.One[Trigger](ctx, q, selectTriggers+` join channels c on c.team_id = t.team_id and c.channel_id = t.channel_id
		where t.id = $1 and t.secret = $2 and t.enabled and c.enabled for update of t`, id, hash(secret))
}

type Editor struct {
	Actor  string
	Member string
}

func SlackMember(team, user string) Editor {
	return Editor{Actor: "slack:" + team + "/" + user, Member: user}
}

type TriggerEdit struct {
	Name, Instructions, Cron, Zone, Creator *string
	Seen                                    *string
}

func (t Trigger) Fingerprint() string { return fingerprint(t.record()) }

func (s *Store) Triggers(ctx context.Context, team, channel, kind string) ([]Trigger, error) {
	return db.All[Trigger](ctx, s.db, selectTriggers+" where team_id = $1 and channel_id = $2 and kind = $3 order by created_at, id", team, channel, kind)
}

func (s *Store) Trigger(ctx context.Context, team, channel, kind, id string) (Trigger, error) {
	return db.One[Trigger](ctx, s.db, selectTriggers+" where team_id = $1 and channel_id = $2 and kind = $3 and id = $4", team, channel, kind, id)
}

var person = regexp.MustCompile(`^[UW][A-Z0-9]{2,}$`)

func (t Trigger) Edited(by Editor, e TriggerEdit, now time.Time) (Trigger, error) {
	was := t
	if err := t.fill(e); err != nil {
		return t, err
	}
	if by.Member != "" && t.Instructions != was.Instructions {
		t.Creator = by.Member
	} else if t.Creator == "" && e.Creator != nil {
		t.Creator = strings.TrimSpace(*e.Creator)
	}
	if !person.MatchString(t.Creator) {
		return t, invalid("Enter the Slack user ID (U…) it runs as.")
	}
	if t.Cron == was.Cron && t.Zone == was.Zone {
		return t, nil
	}
	return t, t.plan(now)
}

func (t *Trigger) fill(e TriggerEdit) error {
	for _, f := range []struct {
		what  string
		to    *string
		given *string
		most  int
		lines bool
	}{
		{t.Kind + " name", &t.Name, e.Name, LongestName, false},
		{t.Kind + " instructions", &t.Instructions, e.Instructions, LongestText, true},
		{"schedule", &t.Cron, e.Cron, LongestCron, false},
		{"time zone", &t.Zone, e.Zone, LongestZone, false},
	} {
		if t.Kind != Schedule && (f.to == &t.Cron || f.to == &t.Zone) {
			continue
		}
		if f.given != nil {
			*f.to = tidy(*f.given)
		}
		switch {
		case *f.to == "":
			return invalid("The %s must not be empty.", f.what)
		case utf8.RuneCountInString(*f.to) > f.most:
			return invalid("The %s must be %d characters or fewer.", f.what, f.most)
		case control.MatchString(*f.to):
			return invalid("The %s must not contain control characters.", f.what)
		case !f.lines && strings.Contains(*f.to, "\n"):
			return invalid("The %s must be one line.", f.what)
		}
	}
	return nil
}

func (t *Trigger) plan(now time.Time) error {
	schedule, err := cron.Parse(t.Cron, t.Zone)
	wrong, one := errors.AsType[cron.WrongField](err)
	switch {
	case one:
		return invalid("In the schedule, %s.", wrong)
	case errors.Is(err, cron.ErrZone):
		return invalid("Give the time zone as an IANA name, e.g. Europe/Berlin.")
	case errors.Is(err, cron.ErrQuestionMark):
		return invalid("Use * instead of ? in the schedule.")
	case err != nil:
		return invalid("Give the schedule as five cron fields: minute hour day month weekday.")
	}
	next, found := schedule.Next(now)
	if !found {
		return invalid("The schedule never runs.")
	}
	if apart := schedule.Closest(now, checkedRuns); apart > 0 && apart < closestRuns {
		return invalid("Runs must be at least one hour apart.")
	}
	t.NextRun = &next
	return nil
}

func (t Trigger) record() map[string]any {
	out := map[string]any{"id": t.ID, "name": t.Name, "instructions": t.Instructions, "creator": t.Creator}
	if t.Kind == Schedule {
		out["cron"], out["timezone"] = t.Cron, t.Zone
	}
	return out
}

func (s *Store) AddTrigger(ctx context.Context, by Editor, team, channel, kind string, e TriggerEdit) (Trigger, error) {
	t, err := Trigger{ID: random(9), TeamID: team, ChannelID: channel, Kind: kind, Enabled: true}.Edited(by, e, s.Now())
	if err != nil {
		return t, err
	}
	var secret []byte
	if kind == Webhook {
		t.Secret = random(32)
		secret = hash(t.Secret)
	}
	err = s.changeTriggers(ctx, team, channel, func(tx pgx.Tx) error {
		var schedules int
		if err := tx.QueryRow(ctx, "select count(*) from triggers where team_id = $1 and channel_id = $2 and kind = 'schedule'", team, channel).Scan(&schedules); err != nil {
			return err
		}
		if kind == Schedule && schedules >= mostSchedules {
			return conflict("A channel can have at most %d schedules.", mostSchedules)
		}
		if err := tx.QueryRow(ctx, `insert into triggers (id, team_id, channel_id, kind, name, instructions, creator, cron, zone, next_run, secret)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning created_at`,
			t.ID, team, channel, kind, t.Name, t.Instructions, t.Creator, t.Cron, t.Zone, t.NextRun, secret).Scan(&t.CreatedAt); err != nil {
			return err
		}
		return Record(ctx, tx, by.Actor, kind+".create", target(team, channel), t.record())
	})
	return t, err
}

func (s *Store) EditTrigger(ctx context.Context, by Editor, team, channel, id string, e TriggerEdit) (Trigger, error) {
	return s.changeTrigger(ctx, team, channel, id, func(tx pgx.Tx, t *Trigger) error {
		was := *t
		if e.Seen != nil && *e.Seen != was.Fingerprint() {
			return conflict("This %s changed in the meantime. Look at it again before you save.", t.Kind)
		}
		var err error
		if *t, err = was.Edited(by, e, s.Now()); err != nil {
			return err
		}
		if *t == was {
			return errUnchanged
		}
		if _, err := tx.Exec(ctx, "update triggers set name = $2, instructions = $3, creator = $4, cron = $5, zone = $6, next_run = $7 where id = $1",
			id, t.Name, t.Instructions, t.Creator, t.Cron, t.Zone, t.NextRun); err != nil {
			return err
		}
		detail := t.record()
		detail["previous"] = was.record()
		return Record(ctx, tx, by.Actor, t.Kind+".update", target(team, channel), detail)
	})
}

func (s *Store) SwitchTrigger(ctx context.Context, by Editor, team, channel, id string, on bool) (Trigger, error) {
	return s.changeTrigger(ctx, team, channel, id, func(tx pgx.Tx, t *Trigger) error {
		if t.Enabled == on {
			return errUnchanged
		}
		t.Enabled = on
		action := ".disable"
		if on {
			action = ".enable"
			if t.Kind == Schedule && (t.NextRun == nil || t.NextRun.Before(s.Now())) {
				if err := t.plan(s.Now()); err != nil {
					return err
				}
			}
		} else if err := dropWaiting(ctx, tx, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "update triggers set enabled = $2, next_run = $3 where id = $1", id, on, t.NextRun); err != nil {
			return err
		}
		return Record(ctx, tx, by.Actor, t.Kind+action, target(team, channel), map[string]any{"id": id, "name": t.Name})
	})
}

func (s *Store) DeleteTrigger(ctx context.Context, by Editor, team, channel, id string) (Trigger, error) {
	return s.changeTrigger(ctx, team, channel, id, func(tx pgx.Tx, t *Trigger) error {
		if err := dropWaiting(ctx, tx, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from triggers where id = $1", id); err != nil {
			return err
		}
		return Record(ctx, tx, by.Actor, t.Kind+".delete", target(team, channel), t.record())
	})
}

func (s *Store) RunNow(ctx context.Context, by Editor, team, channel, id string) (Trigger, error) {
	return s.changeTrigger(ctx, team, channel, id, func(tx pgx.Tx, t *Trigger) error {
		now := s.Now()
		tag, err := tx.Exec(ctx, "update triggers t set next_run = $2 from channels c where t.id = $1 and t.kind = 'schedule' and t.enabled and c.team_id = t.team_id and c.channel_id = t.channel_id and c.enabled", id, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return conflict("Turn the schedule and its channel on to run it.")
		}
		err = WithinBudget(ctx, tx, team, channel)
		if used, over := errors.AsType[*UsedUp](err); over {
			return conflict("%s", used.Error())
		}
		if err != nil {
			return err
		}
		t.NextRun = &now
		return Record(ctx, tx, by.Actor, t.Kind+".run", target(team, channel), map[string]any{"id": id, "name": t.Name})
	})
}

func (s *Store) changeTriggers(ctx context.Context, team, channel string, do func(tx pgx.Tx) error) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		if _, err := lockChoices(ctx, tx, team, channel); err != nil {
			return err
		}
		return do(tx)
	})
	if err == nil {
		s.Timed()
	}
	return err
}

func (s *Store) changeTrigger(ctx context.Context, team, channel, id string, do func(tx pgx.Tx, t *Trigger) error) (Trigger, error) {
	var t Trigger
	err := s.changeTriggers(ctx, team, channel, func(tx pgx.Tx) error {
		var err error
		t, err = db.One[Trigger](ctx, tx, selectTriggers+" where team_id = $1 and channel_id = $2 and id = $3 for update", team, channel, id)
		if errors.Is(err, db.ErrNotFound) {
			return unknown("trigger")
		}
		if err != nil {
			return err
		}
		return do(tx, &t)
	})
	return t, err
}

func dropWaiting(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, "update runs set state = 'done', outcome = 'canceled', ended_at = now() where origin = $1 and state = 'queued'", id)
	return err
}

func recordTriggers(ctx context.Context, tx pgx.Tx, team, channel string, detail map[string]any) error {
	all, err := db.All[Trigger](ctx, tx, selectTriggers+" where team_id = $1 and channel_id = $2 order by created_at, id", team, channel)
	for _, t := range all {
		list, _ := detail[t.Kind+"s"].([]any)
		detail[t.Kind+"s"] = append(list, t.record())
	}
	return err
}

func random(bytes int) string {
	raw := make([]byte, bytes)
	rand.Read(raw)
	return base64.RawURLEncoding.EncodeToString(raw)
}
