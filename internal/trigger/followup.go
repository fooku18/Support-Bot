package trigger

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/cron"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	soonest         = time.Minute
	furthest        = 7 * 24 * time.Hour
	longestRepeated = 30 * 24 * time.Hour
	closestRepeated = 10 * time.Minute
	mostRepeated    = 50
	mostPending     = 3
	mostInstruction = 1000
)

const later = "schedule_followup"

type wish struct {
	At          string
	Cron        string
	Timezone    string
	Until       string
	Instruction string
}

type plan struct {
	Due  time.Time `db:"due_at"`
	Ends time.Time `db:"ends_at"`
	Cron string    `db:"cron"`
	Zone string    `db:"zone"`
}

func (s *Scheduler) FollowUp() tool.Tool {
	return tool.New(tool.Spec{
		Name:        later,
		Description: fmt.Sprintf("Schedule a follow-up in this thread when the requester asks you to do something later (\"in 2 hours\", \"tomorrow at 9\") or repeatedly (\"every weekday at 9\", \"every hour until Friday\"). When it is due, you run again in this thread as the requester and post the result. For one run, work out `at` from the current time in the request, at most 7 days ahead. For a repeating one, give `cron` and the requester's `timezone` instead; runs are at least 10 minutes apart and end at `until` (default 7 days, at most 30) or after %d runs, so every 10 minutes ends after about 8 hours. At most %d pending per thread. Write `instruction` so it stands on its own for one run: what to check or do, whom to mention, and, for a check that should report only a change (\"tell me once it is deployed\"), when to post and when to post nothing; a run that posts nothing stays silent, and each run reads the thread, so it can see what was already reported. Mention only people the requester named, as <@USERID>; for the requester themselves (\"tag me\") write \"mention the requester\", since the follow-up is given their mention, when available, when it runs. Confirm with the returned `scheduled` (the first run) and `until` texts, which Slack shows in each reader's time zone, and say that replying `stop` in the thread cancels pending follow-ups.", mostRepeated, mostPending),
		Public:      true,
		Always:      true,
		InName:      true,
		ByPerson:    true,
		Input: schema.Object(
			schema.May("at", schema.String("One run: when, ISO 8601 with a zone, e.g. 2026-12-08T09:00:00Z")),
			schema.May("cron", schema.String("Repeating runs: five cron fields, minute hour day month weekday, e.g. 0 9 * * 1-5")),
			schema.May("timezone", schema.String("With cron: the IANA zone the requester means, e.g. Europe/Berlin")),
			schema.May("until", schema.String("With cron: when the runs end, ISO 8601 with a zone")),
			schema.Need("instruction", schema.String("").Between(1, mostInstruction)),
		),
	}, s.plan)
}

func (s *Scheduler) plan(ctx context.Context, r tool.Request, in wish) (tool.Result, error) {
	in.Instruction = strings.TrimSpace(in.Instruction)
	now := s.Now()
	p, refusal := read(in, now)
	err := s.DB.Tx(ctx, func(tx pgx.Tx) error {
		t, err := run.Lock(ctx, tx, r.Subject)
		if err != nil {
			return err
		}
		known, err := db.One[plan](ctx, tx, "select due_at, ends_at, cron, zone from followups where run_id = $1 and call_id = $2", r.Run, r.Call)
		if err == nil {
			p, refusal = known, ""
			return nil
		}
		if !errors.Is(err, db.ErrNotFound) {
			return err
		}
		if refusal != "" {
			return nil
		}
		if t == nil || !t.Working(r.Run) {
			refusal = "This request was stopped; nothing was scheduled."
			return nil
		}
		pending, err := t.Planned(ctx)
		if err != nil {
			return err
		}
		if len(pending) >= mostPending {
			refusal = fmt.Sprintf("This thread already has %d pending follow-ups.", mostPending)
			return nil
		}
		_, err = tx.Exec(ctx, "insert into followups (run_id, call_id, instruction, cron, zone, created_at, due_at, ends_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
			r.Run, r.Call, in.Instruction, p.Cron, p.Zone, now, p.Due, p.Ends)
		return err
	})
	if err != nil {
		return tool.Result{}, err
	}
	if refusal != "" {
		return tool.Result{Text: refusal, Error: true}, nil
	}
	s.Poke()
	s.Log.Info("follow-up planned", "run", r.Run, "due", p.Due, "cron", p.Cron, "zone", p.Zone, "ends", p.Ends)
	type answer struct {
		Scheduled string `json:"scheduled"`
		Until     string `json:"until,omitempty"`
	}
	out := answer{Scheduled: shown(p.Due)}
	if p.Cron != "" {
		out.Until = shown(p.Ends)
	}
	return tool.JSON(out)
}

var iso = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$`)

func moment(text string) (time.Time, bool) {
	m := iso.FindStringSubmatchIndex(text)
	if m == nil {
		return time.Time{}, false
	}
	if m[2] < 0 {
		text = text[:m[6]] + ":00" + text[m[6]:]
	}
	at, err := time.Parse(time.RFC3339, text)
	return at, err == nil
}

func read(in wish, now time.Time) (p plan, refusal string) {
	if in.Instruction == "" {
		return plan{}, "Give an instruction."
	}
	if (in.At == "") == (in.Cron == "") {
		return plan{}, "Give either `at` for one follow-up or `cron` for a recurring one."
	}
	if in.At != "" {
		at, ok := moment(in.At)
		switch {
		case !ok:
			return plan{}, "Give `at` as an ISO 8601 time with a zone, e.g. 2026-12-08T09:00:00Z."
		case at.Sub(now) < soonest:
			return plan{}, "The time must be at least one minute from now."
		case at.Sub(now) > furthest:
			return plan{}, "The time must be at most 7 days from now."
		}
		return plan{Due: at, Ends: at}, ""
	}
	if in.Timezone == "" {
		return plan{}, "Give the `timezone` the schedule means, e.g. Europe/Berlin."
	}
	ends := now.Add(furthest)
	if in.Until != "" {
		var ok bool
		if ends, ok = moment(in.Until); !ok {
			return plan{}, "Give `until` as an ISO 8601 time with a zone, e.g. 2026-12-20T18:00:00Z."
		}
		if ends.Sub(now) > longestRepeated {
			return plan{}, "`until` must be at most 30 days from now."
		}
	}
	schedule, err := cron.Parse(in.Cron, in.Timezone)
	wrong, one := errors.AsType[cron.WrongField](err)
	switch {
	case one:
		return plan{}, fmt.Sprintf("In `cron`, %s.", wrong)
	case errors.Is(err, cron.ErrQuestionMark):
		return plan{}, "Use * instead of ? in `cron`."
	case err != nil:
		return plan{}, "Give `cron` as five fields (minute hour day month weekday) and `timezone` as an IANA zone."
	}
	first, found := schedule.Next(now)
	if !found || !first.Before(ends) {
		return plan{}, "The schedule has no run before it ends."
	}
	previous := first
	for runs := 2; ; runs++ {
		next, found := schedule.Next(previous)
		if !found || !next.Before(ends) {
			break
		}
		if runs > mostRepeated {
			ends = next
			break
		}
		if next.Sub(previous) < closestRepeated {
			return plan{}, "Runs must be at least 10 minutes apart."
		}
		previous = next
	}
	return plan{Due: first, Ends: ends, Cron: strings.TrimSpace(in.Cron), Zone: in.Timezone}, ""
}

func utc(at time.Time) string { return at.UTC().Format("2006-01-02 15:04") + " UTC" }

func shown(at time.Time) string {
	return fmt.Sprintf("<!date^%d^{date_short_pretty} at {time}|%s>", at.Unix(), utc(at))
}

type followup struct {
	ID          string `db:"id"`
	Instruction string `db:"instruction"`
	plan
	CreatedAt time.Time `db:"created_at"`
	Team      string    `db:"team_id"`
	Channel   string    `db:"channel_id"`
	Thread    string    `db:"thread_ts"`
	User      string    `db:"user_id"`
	Source    string    `db:"source_ts"`
}

func (f followup) subject() access.Subject {
	return access.Subject{Team: f.Team, Channel: f.Channel, Thread: f.Thread, User: f.User, Source: f.Source}
}

func (f followup) request() string {
	who := ""
	if strings.HasPrefix(f.User, "U") || strings.HasPrefix(f.User, "W") {
		who = " <@" + f.User + ">"
	}
	when := "at " + utc(f.Ends)
	if f.Cron != "" {
		when = fmt.Sprintf("on the schedule `%s` (%s) until %s; this run was due at %s", f.Cron, f.Zone, utc(f.Ends), utc(f.Due))
	}
	return fmt.Sprintf("Scheduled follow-up: the requester%s asked on %s for this %s. Do it now and answer in this thread. Mention someone only if the instruction asks for it. When the instruction says to post nothing this time, your whole final answer is `%s` without quotes or any other text; the server then posts nothing.\n\n%s", who, utc(f.CreatedAt), when, run.NothingToPost, f.Instruction)
}

func (s *Scheduler) followups(ctx context.Context) (later bool, err error) {
	due, err := db.All[followup](ctx, s.DB, `select f.id, f.instruction, f.cron, f.zone, f.created_at, f.due_at, f.ends_at, r.team_id, r.channel_id, r.thread_ts, r.user_id, r.source_ts
		from followups f join runs r on r.id = f.run_id where f.due_at <= $1 order by f.due_at`, s.Now())
	if err != nil {
		return false, err
	}
	var failed []error
	for _, f := range due {
		waits, err := s.followup(ctx, f)
		if err != nil {
			failed = append(failed, fmt.Errorf("follow-up %s: %w", f.ID, err))
		}
		later = later || waits
	}
	return later, errors.Join(failed...)
}

func (s *Scheduler) followup(ctx context.Context, f followup) (waits bool, err error) {
	log := s.Log.With("followup", f.ID, "due", f.Due)
	late, over := s.Now().Sub(f.Due) > grace, false
	if !late {
		limited, cancel := context.WithTimeout(ctx, oneCheck)
		_, err := s.Guard.DuringRun(limited, f.subject())
		cancel()
		if over = access.IsDenied(err); err != nil && !over {
			log.Warn("follow-up waits; slack does not confirm the access", "error", err)
			return true, nil
		}
	}
	conversation := ""
	err = s.DB.Tx(ctx, func(tx pgx.Tx) error {
		t, err := run.Lock(ctx, tx, f.subject())
		if t == nil || err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "select 1 from followups where id = $1 and due_at = $2 for update", f.ID, f.Due)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		switch {
		case over:
			log.Info("follow-up ended; its requester has no access any more")
			_, err := tx.Exec(ctx, "delete from followups where id = $1", f.ID)
			return err
		case late, t.Muted:
			log.Info("follow-up skipped", "late", late, "muted", t.Muted)
			return s.moveOn(ctx, tx, f)
		case t.Busy():
			waits = true
			_, err := tx.Exec(ctx, "update followups set due_at = $2 where id = $1", f.ID, s.Now())
			return err
		}
		if affords, err := affordable(ctx, tx, f.subject().Team, f.subject().Channel); err != nil {
			return err
		} else if !affords {
			log.Info("follow-up skipped; the monthly budget is used up")
			return s.moveOn(ctx, tx, f)
		}
		conversation, _, err = run.Accept(ctx, tx, run.Start{Subject: f.subject(), EventKey: fmt.Sprintf("followup:%s:%d", f.ID, f.Due.Unix()), Kind: run.FollowUp, Text: f.request(), InBudget: true})
		if err != nil {
			return err
		}
		return s.moveOn(ctx, tx, f)
	})
	if err != nil || conversation == "" {
		return waits, err
	}
	log.Info("follow-up started", "conversation", conversation)
	s.Start(conversation)
	return false, nil
}

func (s *Scheduler) moveOn(ctx context.Context, tx pgx.Tx, f followup) error {
	if f.Cron != "" {
		next, found, err := following(f.Cron, f.Zone, s.Now())
		if err != nil {
			return err
		}
		if found && next.Before(f.Ends) {
			_, err := tx.Exec(ctx, "update followups set due_at = $2 where id = $1", f.ID, next)
			return err
		}
	}
	_, err := tx.Exec(ctx, "delete from followups where id = $1", f.ID)
	return err
}
