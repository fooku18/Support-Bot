package run

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/render"
	"lumi/internal/settings"
	"lumi/internal/tool"
	"lumi/internal/weblink"
)

type Run struct {
	ID             string        `db:"id"`
	ConversationID string        `db:"conversation_id"`
	TeamID         string        `db:"team_id"`
	ChannelID      string        `db:"channel_id"`
	ThreadTS       string        `db:"thread_ts"`
	UserID         string        `db:"user_id"`
	SourceTS       string        `db:"source_ts"`
	Kind           string        `db:"kind"`
	Request        string        `db:"request"`
	State          string        `db:"state"`
	Outcome        string        `db:"outcome"`
	Model          string        `db:"model"`
	Effort         string        `db:"effort"`
	Answer         string        `db:"answer"`
	AnswerTS       string        `db:"answer_ts"`
	Retry          bool          `db:"retry"`
	Steps          int           `db:"steps"`
	WorkedMS       int64         `db:"worked_ms"`
	Crashes        int           `db:"crashes"`
	CreatedAt      time.Time     `db:"created_at"`
	Origin         string        `db:"origin"`
	OriginName     string        `db:"origin_name"`
	Instructions   string        `db:"instructions"`
	Guided         bool          `db:"guided"`
	worked         time.Duration `db:"-"`
	declined       bool          `db:"-"`
	before         string        `db:"-"`
}

const (
	stateQueued   = "queued"
	stateWorking  = "working"
	stateAsking   = "asking"
	stateWaiting  = "waiting"
	stateAnswered = "answered"
	stateDone     = "done"
)

const (
	outcomeAnswer   = "answer"
	outcomeStopped  = "stopped"
	outcomeFailed   = "failed"
	outcomeCanceled = "canceled"
	outcomeWithheld = "withheld"
	outcomeReplaced = "replaced"
)

const runColumns = `id, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, kind, request, state, outcome, model, effort, answer, answer_ts, retry, steps, worked_ms, crashes, created_at, origin, origin_name, instructions,
	exists (select 1 from questions q where q.run_id = runs.id and q.answer->>'by' <> runs.user_id)
	or exists (select 1 from corrections c where c.run_id = runs.id and c.read and c.user_id not in ('', runs.user_id)) as guided`

func (r Run) Subject() access.Subject {
	return access.Subject{Team: r.TeamID, Channel: r.ChannelID, Thread: r.ThreadTS, User: r.UserID, Source: r.SourceTS}
}

type Start struct {
	access.Subject
	EventKey string
	Kind     string
	Text     string
	Model    string
	Effort   string
	Trigger  settings.Trigger
	InBudget bool
}

func Accept(ctx context.Context, tx pgx.Tx, s Start) (conversation string, created bool, err error) {
	place := s.Subject
	place.Thread = cmp.Or(s.Thread, s.EventKey)
	if _, err := tx.Exec(ctx, "insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) on conflict do nothing", s.Team, s.Channel, place.Thread); err != nil {
		return "", false, err
	}
	c, err := lockThread(ctx, tx, place)
	if err != nil {
		return "", false, err
	}
	conversation = c.ID
	kind := cmp.Or(s.Kind, Mention)
	if c.Muted && !kinds[kind].Asked {
		return conversation, false, nil
	}
	var known bool
	if err := tx.QueryRow(ctx, "select exists (select 1 from runs where event_key = $1)", s.EventKey).Scan(&known); err != nil || known {
		return conversation, false, err
	}
	if !s.InBudget {
		if err := settings.WithinBudget(ctx, tx, s.Team, s.Channel); err != nil {
			return conversation, false, err
		}
	}
	tag, err := tx.Exec(ctx, `insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, model, effort, origin, origin_name, instructions)
		values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (event_key) do nothing`,
		s.EventKey, kind, conversation, s.Team, s.Channel, s.Thread, s.User, s.Source, s.Text, s.Model, s.Effort, s.Trigger.ID, s.Trigger.Name, s.Trigger.Instructions)
	if err != nil || tag.RowsAffected() == 0 {
		return conversation, false, err
	}
	if !kinds[kind].Ends {
		return conversation, true, nil
	}
	return conversation, true, giveUpQuestion(ctx, tx, conversation)
}

type conversation struct {
	ID      string `db:"id"`
	Muted   bool   `db:"muted"`
	Steered bool   `db:"steered"`
}

func lockThread(ctx context.Context, tx pgx.Tx, s access.Subject) (conversation, error) {
	return db.One[conversation](ctx, tx, "select id, muted, steered from conversations where team_id = $1 and channel_id = $2 and thread_ts = $3 for update", s.Team, s.Channel, s.Thread)
}

func (s store) locked(ctx context.Context, r Run, change func(tx pgx.Tx) error) error {
	return s.write(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select 1 from conversations where id = $1 for update", r.ConversationID); err != nil {
			return err
		}
		return change(tx)
	})
}

type store struct {
	db   *db.DB
	full func(ctx context.Context, err error)
}

func (s store) insist(ctx context.Context, write func() error) error {
	return s.db.Insist(ctx, write, func(err error) { s.full(ctx, err) })
}

func (s store) write(ctx context.Context, change func(tx pgx.Tx) error) error {
	return s.insist(ctx, func() error { return s.db.Tx(ctx, change) })
}

func (s store) next(ctx context.Context, conversation string) (Run, bool, error) {
	r, err := db.One[Run](ctx, s.db, "select "+runColumns+` from runs where conversation_id = $1 and state not in ('waiting', 'done')
		and (state <> 'queued' or not exists (select 1 from runs where conversation_id = $1 and state = 'waiting')) order by created_at, id limit 1`, conversation)
	if errors.Is(err, db.ErrNotFound) {
		return Run{}, false, nil
	}
	r.worked = time.Duration(r.WorkedMS) * time.Millisecond
	return r, err == nil, err
}

func (s store) open(ctx context.Context) ([]string, error) {
	return db.Strings(ctx, s.db, "select distinct conversation_id from runs where kind <> $1 and state not in ('waiting', 'done')", Ask)
}

type stored struct {
	RunID  string          `db:"run_id"`
	Role   string          `db:"role"`
	Blocks json.RawMessage `db:"blocks"`
	Stop   string          `db:"stop"`
}

type turn struct {
	llm.Message
	stop llm.Stop
}

func (s store) history(ctx context.Context, conversation string) ([]turn, error) {
	rows, err := db.All[stored](ctx, s.db, "select run_id, role, blocks, stop from messages join conversations c on c.id = conversation_id and c.epoch = messages.epoch where c.id = $1 order by seq", conversation)
	if err != nil {
		return nil, err
	}
	out := make([]turn, 0, len(rows))
	for _, r := range rows {
		t := turn{Message: llm.Message{Role: llm.Role(r.Role), Run: r.RunID}, stop: llm.Stop(r.Stop)}
		if err := json.Unmarshal(r.Blocks, &t.Blocks); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func (s store) begin(ctx context.Context, r Run, seq int, turns ...turn) error {
	return s.write(ctx, func(tx pgx.Tx) error {
		for i, t := range turns {
			if err := appendTurn(ctx, tx, r.ConversationID, seq+i, t); err != nil {
				return err
			}
		}
		return moved(tx.Exec(ctx, "update runs set state = 'working', model = $2, effort = $3 where id = $1 and state = 'queued'", r.ID, r.Model, r.Effort))
	})
}

func (s store) step(ctx context.Context, r Run, seq int, t turn) error {
	return s.write(ctx, func(tx pgx.Tx) error {
		if err := appendTurn(ctx, tx, r.ConversationID, seq, t); err != nil {
			return err
		}
		return moved(tx.Exec(ctx, "update runs set steps = $2, worked_ms = $3, model = $4, crashes = 0 where id = $1 and state = 'working'", r.ID, r.Steps, r.worked.Milliseconds(), r.Model))
	})
}

var errMoved = errors.New("somebody ended the run or answered its question")

func moved(tag pgconn.CommandTag, err error) error {
	if err == nil && tag.RowsAffected() == 0 {
		return errMoved
	}
	return err
}

type correction struct {
	By        string `db:"user_id"`
	Text      string `db:"text"`
	Overtaken bool   `db:"overtaken"`
}

func (s store) corrections(ctx context.Context, r Run, seq int) (read turn, guided bool, err error) {
	t := turn{Message: llm.Message{Role: llm.User, Run: r.ID}}
	err = s.write(ctx, func(tx pgx.Tx) error {
		t.Blocks, guided = nil, false
		texts, err := db.All[correction](ctx, tx, `with taken as (update corrections set read = true where run_id = $1 and not read returning source_ts, user_id, text)
			select user_id, text, exists (select 1 from corrections where run_id = $1 and read and source_ts > taken.source_ts) as overtaken from taken order by source_ts`, r.ID)
		if err != nil || len(texts) == 0 {
			return err
		}
		for _, c := range texts {
			by, prefix := cmp.Or(c.By, r.UserID), correctionPrefix
			guided = guided || by != r.UserID
			if c.Overtaken {
				prefix = overtakenPrefix
			}
			t.Blocks = append(t.Blocks, llm.Block{Kind: llm.Text, Text: fmt.Sprintf(prefix, r.named(by)) + c.Text})
			if access.IsBot(by) {
				continue
			}
			if err := weblink.Keep(ctx, tx, r.ConversationID, c.Text); err != nil {
				return err
			}
		}
		return appendTurn(ctx, tx, r.ConversationID, seq, t)
	})
	return t, guided, err
}

func (r Run) named(by string) string {
	if by == r.UserID {
		return "The requester"
	}
	return render.Person(by) + ", who did not make the request,"
}

func (s store) stoppedBefore(ctx context.Context, r Run) (notice string, err error) {
	var retry bool
	if slices.Contains(unasked, r.Kind) {
		return "", nil
	}
	err = s.db.QueryRow(ctx, `select answer, retry from runs where conversation_id = $1 and kind <> all($4)
		and created_at < (select min(created_at) from runs where conversation_id = $1 and (id = $2 or source_ts = nullif($3, '')))
		order by created_at desc, id desc limit 1`, r.ConversationID, r.ID, r.SourceTS, unasked).Scan(&notice, &retry)
	if errors.Is(err, db.ErrNotFound) || (err == nil && !retry) {
		return "", nil
	}
	notice, _, _ = strings.Cut(notice, "\n\n")
	return notice, err
}

func (s store) replacedBefore(ctx context.Context, r Run) (replaced bool, err error) {
	err = s.db.QueryRow(ctx, `select outcome = $3 from runs where conversation_id = $1 and created_at < (select created_at from runs where id = $2)
		order by created_at desc, id desc limit 1`, r.ConversationID, r.ID, outcomeReplaced).Scan(&replaced)
	if errors.Is(err, db.ErrNotFound) {
		return false, nil
	}
	return replaced, err
}

func (s store) modelOf(ctx context.Context, conversation string) (key string, err error) {
	err = s.db.QueryRow(ctx, "select model from conversations where id = $1", conversation).Scan(&key)
	return key, err
}

func (s store) firstInDirect(ctx context.Context, r Run) (first bool, err error) {
	if !r.Direct() {
		return false, nil
	}
	err = s.db.QueryRow(ctx, "select not exists (select 1 from runs where team_id = $1 and channel_id = $2 and answer_ts <> '' and outcome <> $3)", r.TeamID, r.ChannelID, outcomeCanceled).Scan(&first)
	return first, err
}

func (s store) mentionWaits(ctx context.Context, r Run) (waits bool, err error) {
	err = s.db.QueryRow(ctx, "select exists (select 1 from runs where conversation_id = $1 and state = 'queued' and kind = $2)", r.ConversationID, Mention).Scan(&waits)
	return waits, err
}

func appendTurn(ctx context.Context, tx pgx.Tx, conversation string, seq int, t turn) error {
	raw, err := json.Marshal(t.Blocks)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "insert into messages (conversation_id, epoch, seq, run_id, role, blocks, stop) select id, epoch, $2, $3, $4, $5, $6 from conversations where id = $1",
		conversation, seq, t.Run, string(t.Role), raw, string(t.stop))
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
	return s.insist(ctx, func() error {
		_, err := s.db.Exec(context.WithoutCancel(ctx), "insert into tool_results (run_id, call_id, result) values ($1, $2, $3) on conflict do nothing", run, call, r)
		return err
	})
}

func (s store) answered(ctx context.Context, r Run) error {
	return s.locked(ctx, r, func(tx pgx.Tx) error {
		if err := moved(tx.Exec(ctx, "update runs set state = 'answered', outcome = $2, answer = $3, retry = $4, model = $5, effort = $6, steps = $7 where id = $1 and state in ('queued', 'working')", r.ID, r.Outcome, r.Answer, r.Retry, r.Model, r.Effort, r.Steps)); err != nil {
			return err
		}
		if r.declined {
			if _, err := tx.Exec(ctx, "delete from messages where run_id = $1", r.ID); err != nil {
				return err
			}
		}
		return nameLate(ctx, tx, r)
	})
}

func nameLate(ctx context.Context, tx pgx.Tx, r Run) error {
	_, err := tx.Exec(ctx, "update runs set answer = answer || $2 where id = $1 and exists (select 1 from corrections where run_id = $1 and not read)", r.ID, "\n\n"+lateCorrection)
	return err
}

func (s store) atWork(ctx context.Context, run string, yes bool) error {
	_, err := s.db.Exec(ctx, "update runs set at_work = $2 where id = $1", run, yes)
	return err
}

func (s store) interrupted(ctx context.Context, run string) error {
	_, err := s.db.Exec(ctx, "update runs set crashes = crashes + 1 where id = $1 and state in ('queued', 'working')", run)
	return err
}

func (s store) done(ctx context.Context, r Run, now time.Time) error {
	return s.locked(ctx, r, func(tx pgx.Tx) error {
		if err := moved(tx.Exec(ctx, `update runs set state = 'done', outcome = $2, answer_ts = $3, answer = case when $2 <> 'answer' and $3 <> '' then $5 else answer end, retry = retry and $2 not in ('withheld', 'replaced'), ended_at = now(),
			published = case when $2 = 'answer' and $3 <> '' then array(select project_id from publications where run_id = $1 and iid <> 0 and commit <> '' and not sending order by project_id) else '{}' end
			where id = $1 and state = $4`, r.ID, r.Outcome, r.AnswerTS, r.State, r.Answer)); err != nil {
			return err
		}
		return planFolds(ctx, tx, r, now)
	})
}

func (s store) over(ctx context.Context, run string) (over bool, err error) {
	err = s.db.QueryRow(ctx, "select state = 'done' from runs where id = $1", run).Scan(&over)
	return over, err
}

func Latch(d *db.DB) func(ctx context.Context, conversation string) error {
	return func(ctx context.Context, conversation string) error {
		_, err := d.Exec(ctx, "update conversations set private = true where id = $1 and not private", conversation)
		return err
	}
}

func (s store) steered(ctx context.Context, conversation string) (yes bool, err error) {
	err = s.db.QueryRow(ctx, "select steered from conversations where id = $1", conversation).Scan(&yes)
	return yes, err
}

func (s store) private(ctx context.Context, conversation string) (private bool, err error) {
	err = s.db.QueryRow(ctx, "select private from conversations where id = $1", conversation).Scan(&private)
	return private, err
}
