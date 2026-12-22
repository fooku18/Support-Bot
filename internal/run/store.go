package run

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/tool"
)

type Run struct {
	ID             string        `db:"id"`
	ConversationID string        `db:"conversation_id"`
	TeamID         string        `db:"team_id"`
	ChannelID      string        `db:"channel_id"`
	ThreadTS       string        `db:"thread_ts"`
	UserID         string        `db:"user_id"`
	SourceTS       string        `db:"source_ts"`
	Request        string        `db:"request"`
	State          string        `db:"state"`
	Outcome        string        `db:"outcome"`
	Model          string        `db:"model"`
	Effort         string        `db:"effort"`
	Answer         string        `db:"answer"`
	AnswerTS       string        `db:"answer_ts"`
	Steps          int           `db:"steps"`
	WorkedMS       int64         `db:"worked_ms"`
	CreatedAt      time.Time     `db:"created_at"`
	worked         time.Duration `db:"-"`
}

const (
	stateQueued   = "queued"
	stateWorking  = "working"
	stateAnswered = "answered"
	stateDone     = "done"
)

const (
	outcomeAnswer   = "answer"
	outcomeStopped  = "stopped"
	outcomeFailed   = "failed"
	outcomeCanceled = "canceled"
	outcomeWithheld = "withheld"
)

const runColumns = `id, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, model, effort, answer, answer_ts, steps, worked_ms, created_at`

func (r Run) Subject() access.Subject {
	return access.Subject{Team: r.TeamID, Channel: r.ChannelID, Thread: r.ThreadTS, User: r.UserID, Source: r.SourceTS}
}

type Start struct {
	access.Subject
	EventKey string
	Text     string
}

func Accept(ctx context.Context, tx pgx.Tx, s Start) (conversation string, created bool, err error) {
	if _, err := tx.Exec(ctx, "insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) on conflict do nothing", s.Team, s.Channel, s.Thread); err != nil {
		return "", false, err
	}
	if err := tx.QueryRow(ctx, "select id from conversations where team_id = $1 and channel_id = $2 and thread_ts = $3 order by epoch desc limit 1 for update", s.Team, s.Channel, s.Thread).Scan(&conversation); err != nil {
		return "", false, err
	}
	tag, err := tx.Exec(ctx, `insert into runs (event_key, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request)
		values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (event_key) do nothing`,
		s.EventKey, conversation, s.Team, s.Channel, s.Thread, s.User, s.Source, s.Text)
	return conversation, tag.RowsAffected() == 1, err
}

type store struct {
	db *db.DB
}

func (s store) next(ctx context.Context, conversation string) (Run, bool, error) {
	r, err := db.One[Run](ctx, s.db, "select "+runColumns+" from runs where conversation_id = $1 and state <> 'done' order by created_at, id limit 1", conversation)
	if errors.Is(err, db.ErrNotFound) {
		return Run{}, false, nil
	}
	r.worked = time.Duration(r.WorkedMS) * time.Millisecond
	return r, err == nil, err
}

func (s store) open(ctx context.Context) ([]string, error) {
	rows, err := s.db.Query(ctx, "select distinct conversation_id from runs where state <> 'done'")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

type stored struct {
	RunID  string          `db:"run_id"`
	Role   string          `db:"role"`
	Blocks json.RawMessage `db:"blocks"`
	Stop   string          `db:"stop"`
}

type turn struct {
	llm.Message
	run  string
	stop llm.Stop
}

func (s store) history(ctx context.Context, conversation string) ([]turn, error) {
	rows, err := db.All[stored](ctx, s.db, "select run_id, role, blocks, stop from messages where conversation_id = $1 order by seq", conversation)
	if err != nil {
		return nil, err
	}
	out := make([]turn, 0, len(rows))
	for _, r := range rows {
		t := turn{Message: llm.Message{Role: llm.Role(r.Role)}, run: r.RunID, stop: llm.Stop(r.Stop)}
		if err := json.Unmarshal(r.Blocks, &t.Blocks); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func (s store) begin(ctx context.Context, r Run, blocks []llm.Block) error {
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		var seq int
		if err := tx.QueryRow(ctx, "select coalesce(max(seq) + 1, 0) from messages where conversation_id = $1", r.ConversationID).Scan(&seq); err != nil {
			return err
		}
		if err := appendTurn(ctx, tx, r, seq, turn{Message: llm.Message{Role: llm.User, Blocks: blocks}}); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update runs set state = 'working', model = $2, effort = $3 where id = $1", r.ID, r.Model, r.Effort)
		return err
	})
}

func (s store) step(ctx context.Context, r Run, seq int, t turn) error {
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		if err := appendTurn(ctx, tx, r, seq, t); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update runs set steps = $2, worked_ms = $3 where id = $1", r.ID, r.Steps, r.worked.Milliseconds())
		return err
	})
}

func appendTurn(ctx context.Context, tx pgx.Tx, r Run, seq int, t turn) error {
	raw, err := json.Marshal(t.Blocks)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "insert into messages (conversation_id, seq, run_id, role, blocks, stop) values ($1, $2, $3, $4, $5, $6)",
		r.ConversationID, seq, r.ID, string(t.Role), raw, string(t.stop))
	return err
}

func (s store) results(ctx context.Context, run string) (map[string]tool.Result, error) {
	rows, err := s.db.Query(ctx, "select call_id, result from tool_results where run_id = $1", run)
	if err != nil {
		return nil, err
	}
	out := map[string]tool.Result{}
	var id string
	var result tool.Result
	_, err = pgx.ForEachRow(rows, []any{&id, &result}, func() error {
		out[id] = result
		result = tool.Result{}
		return nil
	})
	return out, err
}

func (s store) saveResult(ctx context.Context, run, call string, r tool.Result) error {
	_, err := s.db.Exec(ctx, "insert into tool_results (run_id, call_id, result) values ($1, $2, $3) on conflict do nothing", run, call, r)
	return err
}

func (s store) answered(ctx context.Context, r Run) error {
	_, err := s.db.Exec(ctx, "update runs set state = 'answered', outcome = $2, answer = $3, model = $4, effort = $5 where id = $1", r.ID, r.Outcome, r.Answer, r.Model, r.Effort)
	return err
}

func (s store) done(ctx context.Context, r Run) error {
	_, err := s.db.Exec(ctx, "update runs set state = 'done', outcome = $2, answer_ts = $3, ended_at = now() where id = $1", r.ID, r.Outcome, r.AnswerTS)
	return err
}

func Latch(d *db.DB) func(ctx context.Context, conversation string) error {
	return func(ctx context.Context, conversation string) error {
		_, err := d.Exec(ctx, "update conversations set private = true where id = $1 and not private", conversation)
		return err
	}
}
