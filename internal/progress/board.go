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
	"lumi/internal/db"
	"lumi/internal/keyed"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

const (
	statusEvent = "support_agent_run_status"
	hourglass   = "hourglass_flowing_sand"
	betweenEdit = 3 * time.Second
)

var retryWaits = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute}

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
	b.group = keyed.New(ctx, b.tend)
	return b
}

func (b *Board) Wait() { b.group.Wait() }

func (b *Board) Recover(ctx context.Context) error {
	rows, err := b.db.Query(ctx, `select r.id, r.team_id, r.channel_id, r.thread_ts, r.user_id, r.source_ts from progress p join runs r on r.id = p.run_id
		where r.state not in ('queued', 'working', 'answered')`)
	if err != nil {
		return err
	}
	var r run.Run
	_, err = pgx.ForEachRow(rows, []any{&r.ID, &r.TeamID, &r.ChannelID, &r.ThreadTS, &r.UserID, &r.SourceTS}, func() error {
		b.Ended(ctx, r)
		return nil
	})
	return err
}

func (b *Board) Working(_ context.Context, r run.Run) {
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
			m, known, err = b.open(ctx, v)
		}
		if err == nil && v.working {
			tries = 0
			b.pause(ctx, v, b.show(ctx, v, &m))
			continue
		}
		if err == nil && known {
			err = b.remove(ctx, v.run, &m)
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

func (b *Board) open(ctx context.Context, v view) (m message, known bool, err error) {
	if v.working {
		tag, err := b.db.Exec(ctx, "insert into progress (run_id) values ($1) on conflict do nothing", v.run.ID)
		if err != nil {
			return m, false, err
		}
		if err := b.guard.Mark(ctx, v.run.Subject(), hourglass, true); err != nil {
			b.log.Warn("reaction not set", "run", v.run.ID, "error", err)
		}
		if tag.RowsAffected() == 1 {
			return m, true, nil
		}
	}
	var steps []Step
	err = b.db.QueryRow(ctx, "select message_ts, steps from progress where run_id = $1", v.run.ID).Scan(&m.ts, &steps)
	if errors.Is(err, db.ErrNotFound) {
		return m, false, nil
	}
	m.unsure = m.ts == ""
	b.change(v.run.ID, func(v *view) {
		if v.steps == nil {
			v.steps = steps
		}
	})
	return m, err == nil, err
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
	err := b.put(ctx, v.run, m, access.Message{Text: text, Blocks: blocks, Metadata: &slackapi.Metadata{EventType: statusEvent, EventPayload: payload}})
	if err != nil && ctx.Err() == nil {
		b.log.Warn("status message not shown", "run", v.run.ID, "error", err)
	}
	if err == nil || access.IsDenied(err) || slacktransport.Refused(err) {
		m.last, m.checklist = string(raw), v.steps != nil
	}
	m.at = time.Now()
	return betweenEdit
}

func (b *Board) put(ctx context.Context, r run.Run, m *message, content access.Message) error {
	if m.ts == "" && m.unsure {
		found, err := b.find(ctx, r)
		if err != nil {
			return err
		}
		if len(found) > 0 {
			m.ts = found[0]
		}
	}
	if m.ts != "" {
		return b.guard.Update(ctx, r.Subject(), m.ts, content)
	}
	ts, err := b.guard.Post(ctx, r.Subject(), content)
	if err != nil {
		m.unsure = m.unsure || !access.NothingPosted(err)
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
	messages, err := slack.Thread(ctx, r.ChannelID, r.ThreadTS, r.SourceTS)
	if err != nil {
		return nil, fmt.Errorf("look for the status message: %w", err)
	}
	var found []string
	for _, one := range messages {
		var payload struct {
			RunID string `json:"run_id"`
		}
		json.Unmarshal(one.Metadata.EventPayload, &payload)
		if one.Metadata.EventType == statusEvent && payload.RunID == r.ID {
			found = append(found, one.TS)
		}
	}
	return found, nil
}

func (b *Board) remove(ctx context.Context, r run.Run, m *message) error {
	var problems []error
	try := func(err error) {
		if slacktransport.Refused(err) {
			b.log.Warn("slack does not let the progress of a run be removed", "run", r.ID, "error", err)
		} else if err != nil {
			problems = append(problems, err)
		}
	}
	shown := []string{m.ts}
	if m.unsure {
		found, err := b.find(ctx, r)
		try(err)
		shown = append(shown, found...)
	}
	for _, ts := range shown {
		if ts != "" {
			try(b.guard.RemoveOwn(ctx, r.Subject(), ts))
		}
	}
	try(b.guard.Mark(ctx, r.Subject(), hourglass, false))
	if len(problems) == 0 {
		_, err := b.db.Exec(ctx, "delete from progress where run_id = $1", r.ID)
		try(err)
	}
	return errors.Join(problems...)
}
