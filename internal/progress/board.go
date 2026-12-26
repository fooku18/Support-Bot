package progress

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/keyed"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

const (
	hourglass   = "hourglass_flowing_sand"
	betweenEdit = 3 * time.Second
	surelyGone  = time.Minute
)

var retryWaits = []time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second, 2 * time.Minute}

type Board struct {
	db    *db.DB
	guard *access.Guard
	log   *slog.Logger
	group *keyed.Group
	mu    sync.Mutex
	views map[string]*view
}

type view struct {
	run     run.Run
	working bool
	line    string
	steps   []Step
	changed chan struct{}
}

func New(ctx context.Context, d *db.DB, guard *access.Guard, log *slog.Logger) *Board {
	b := &Board{db: d, guard: guard, log: log, views: map[string]*view{}}
	b.group = keyed.New(ctx, b.work)
	return b
}

func (b *Board) Part() run.Part {
	return run.Part{Working: b.Working, Calling: b.Calling, Ended: b.Ended}
}

func (b *Board) work(ctx context.Context, id string) (again bool) {
	again, err := crash.Safely(func() (bool, error) { return b.tend(ctx, id), nil })
	if err != nil {
		b.log.Error("showing the progress of a run crashed", "run", id, "error", err)
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.views, id)
	}
	return again
}

func (b *Board) Wait() { b.group.Wait() }

func (b *Board) Recover(ctx context.Context) error {
	rows, err := b.db.Query(ctx, `select r.id, r.team_id, r.channel_id, r.thread_ts, r.user_id, r.source_ts, r.state = 'done' from progress p join runs r on r.id = p.run_id
		where r.state not in ('queued', 'working', 'answered')`)
	if err != nil {
		return err
	}
	var r run.Run
	var over bool
	_, err = pgx.ForEachRow(rows, []any{&r.ID, &r.TeamID, &r.ChannelID, &r.ThreadTS, &r.UserID, &r.SourceTS, &over}, func() error {
		if b.unaware(r.ID, over) {
			b.Ended(ctx, r)
		}
		return nil
	})
	return err
}

func (b *Board) unaware(id string, over bool) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	v := b.views[id]
	return v == nil || over && v.working
}

func (b *Board) Working(_ context.Context, r run.Run) {
	if r.Apart() {
		return
	}
	b.set(r, func(v *view) {
		if !v.working {
			v.steps = nil
		}
		v.working, v.line = true, thinking
	})
}

func (b *Board) Calling(_ context.Context, r run.Run, call llm.Block) {
	if line := activity(call.Name, call.Input); line != "" {
		b.change(r.ID, func(v *view) { v.line = line })
	}
}

func (b *Board) Meanwhile(run, line string) (back func()) {
	before := ""
	b.change(run, func(v *view) { before, v.line = v.line, line })
	return func() {
		b.change(run, func(v *view) {
			if v.line == line {
				v.line = before
			}
		})
	}
}

func (b *Board) Ended(_ context.Context, r run.Run) {
	b.set(r, func(v *view) { v.working = false })
}

func (b *Board) set(r run.Run, f func(v *view)) {
	b.mu.Lock()
	if b.views[r.ID] == nil {
		b.views[r.ID] = &view{run: r, changed: make(chan struct{}, 1)}
	}
	b.mu.Unlock()
	b.change(r.ID, f)
	b.group.Wake(r.ID)
}

func (b *Board) change(id string, f func(v *view)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if v := b.views[id]; v != nil {
		f(v)
		select {
		case v.changed <- struct{}{}:
		default:
		}
	}
}

func (b *Board) look(id string) (view, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	v := b.views[id]
	if v == nil {
		return view{}, false
	}
	select {
	case <-v.changed:
	default:
	}
	return *v, true
}

func (b *Board) forget(id string) (again bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if v := b.views[id]; v != nil && v.working {
		return true
	}
	delete(b.views, id)
	return false
}

type message struct {
	ts        string
	unsure    bool
	doubt     time.Time
	last      string
	at        time.Time
	checklist bool
}

func (b *Board) tend(ctx context.Context, id string) (again bool) {
	var m message
	for known, tries := false, 0; ctx.Err() == nil; {
		v, ok := b.look(id)
		if !ok {
			return false
		}
		var err error
		if !known {
			if known, err = b.open(ctx, v, &m); known {
				continue
			}
		}
		if err == nil && v.working {
			tries = 0
			b.pause(ctx, v, b.show(ctx, v, &m))
			continue
		}
		if err == nil && known {
			known, err = false, b.remove(ctx, v.run, &m)
		}
		if err == nil || (!v.working && tries == len(retryWaits)) {
			return b.forget(id)
		}
		b.log.Warn("the progress of a run is not up to date", "run", id, "error", err)
		b.pause(ctx, v, retryWaits[min(tries, len(retryWaits)-1)])
		tries++
	}
	return false
}

func (b *Board) pause(ctx context.Context, v view, d time.Duration) {
	var timer <-chan time.Time
	if d > 0 {
		timer = time.After(d)
	}
	select {
	case <-ctx.Done():
	case <-v.changed:
	case <-timer:
	}
}

func (b *Board) open(ctx context.Context, v view, m *message) (known bool, err error) {
	*m = message{doubt: m.doubt}
	if v.working {
		tag, err := b.db.Exec(ctx, "insert into progress (run_id) values ($1) on conflict do nothing", v.run.ID)
		if err != nil {
			return false, err
		}
		if err := b.guard.Mark(ctx, v.run.Subject(), hourglass, true); err != nil {
			b.log.Warn("reaction not set", "run", v.run.ID, "error", err)
		}
		if tag.RowsAffected() == 1 {
			return true, nil
		}
	}
	var steps []Step
	err = b.db.QueryRow(ctx, "select posting and message_ts = '', message_ts, steps from progress where run_id = $1", v.run.ID).Scan(&m.unsure, &m.ts, &steps)
	if errors.Is(err, db.ErrNotFound) {
		return false, nil
	}
	if m.unsure && m.doubt.IsZero() {
		m.doubt = time.Now()
	}
	b.change(v.run.ID, func(v *view) {
		if v.steps == nil {
			v.steps = steps
		}
	})
	return err == nil, err
}

func (b *Board) show(ctx context.Context, v view, m *message) time.Duration {
	text, blocks := content(v.line, v.steps)
	raw, _ := json.Marshal(blocks)
	if string(raw) == m.last {
		return 0
	}
	if rest := time.Until(m.at.Add(betweenEdit)); rest > 0 && (m.checklist || v.steps == nil) {
		return rest
	}
	payload, _ := json.Marshal(map[string]string{"run_id": v.run.ID})
	err := b.put(ctx, v.run, m, access.Message{Text: text, Blocks: blocks, Metadata: &slackapi.Metadata{EventType: run.StatusEvent, EventPayload: payload}})
	if err != nil && ctx.Err() == nil {
		b.log.Warn("status message not shown", "run", v.run.ID, "error", err)
	}
	if err == nil || access.IsDenied(err) || slacktransport.Refused(err) {
		m.last, m.checklist = string(raw), v.steps != nil
	}
	m.at = time.Now().Add(slacktransport.RetryAfter(err))
	return time.Until(m.at.Add(betweenEdit))
}

func (b *Board) put(ctx context.Context, r run.Run, m *message, content access.Message) error {
	if m.ts == "" && m.unsure {
		found, err := b.find(ctx, r)
		if err != nil {
			return err
		}
		if len(found) > 0 {
			m.ts, m.doubt = found[0], time.Time{}
		}
	}
	if m.ts != "" {
		return b.guard.Update(ctx, r.Subject(), m.ts, content)
	}
	if _, err := b.db.Exec(ctx, "update progress set posting = true where run_id = $1", r.ID); err != nil {
		return err
	}
	ts, err := b.guard.Post(ctx, r.Subject(), content)
	if err != nil {
		if !access.NothingPosted(err) {
			m.unsure, m.doubt = true, time.Now()
		}
		return err
	}
	m.ts = ts
	_, err = b.db.Exec(ctx, "update progress set message_ts = $2 where run_id = $1", r.ID, ts)
	return err
}

func (b *Board) find(ctx context.Context, r run.Run) ([]string, error) {
	slack, err := b.guard.Slack(ctx, r.TeamID)
	if err != nil {
		return nil, err
	}
	messages, _, err := slack.Replies(ctx, r.ChannelID, r.ThreadTS, r.SourceTS, "", 20)
	if err != nil {
		return nil, fmt.Errorf("look for the status message: %w", err)
	}
	var found []string
	for _, one := range messages {
		var payload struct {
			RunID string `json:"run_id"`
		}
		json.Unmarshal(one.Metadata.EventPayload, &payload)
		if one.Metadata.EventType == run.StatusEvent && payload.RunID == r.ID {
			found = append(found, one.TS)
		}
	}
	return found, nil
}

func (b *Board) remove(ctx context.Context, r run.Run, m *message) error {
	var problems []error
	try := func(err error) bool {
		if slacktransport.Refused(err) || errors.Is(err, db.ErrNotFound) {
			b.log.Warn("the progress of a run cannot be removed", "run", r.ID, "error", err)
			return true
		}
		if err != nil {
			problems = append(problems, err)
		}
		return err == nil
	}
	left := m.ts
	if m.ts != "" && try(b.guard.RemoveOwn(ctx, r.Subject(), m.ts)) {
		left = ""
	}
	if m.unsure {
		found, err := b.find(ctx, r)
		try(err)
		for _, ts := range found {
			if ts != m.ts {
				m.doubt = time.Time{}
				try(b.guard.RemoveOwn(ctx, r.Subject(), ts))
			}
		}
		if time.Since(m.doubt) < surelyGone {
			problems = append(problems, errors.New("a status message slack did not confirm may still appear"))
		}
	}
	try(b.guard.Mark(ctx, r.Subject(), hourglass, false))
	if len(problems) == 0 {
		_, err := b.db.Exec(ctx, "delete from progress where run_id = $1", r.ID)
		return err
	}
	_, err := b.db.Exec(ctx, "update progress set posting = $2, message_ts = $3, steps = null, step_updates = 0 where run_id = $1", r.ID, m.unsure, left)
	return errors.Join(append(problems, err)...)
}
