package run

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type Thread struct {
	Runs         []Run
	Muted        bool
	Steered      bool
	conversation string
	tx           pgx.Tx
}

func Lock(ctx context.Context, tx pgx.Tx, s access.Subject) (*Thread, error) {
	c, err := lockThread(ctx, tx, s)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t := &Thread{tx: tx, conversation: c.ID, Muted: c.Muted, Steered: c.Steered}
	t.Runs, err = db.All[Run](ctx, tx, "select "+runColumns+` from runs where conversation_id = $1
		and (state <> 'done' or retry or id = (select id from runs where conversation_id = $1 and kind <> all($2) and outcome <> 'silent' order by created_at desc, id desc limit 1))
		order by created_at, id for no key update`, t.conversation, apart)
	return t, err
}

func (r Run) asked() bool { return r.State == stateAsking || r.State == stateWaiting }

func (r Run) open() bool { return r.State != stateDone && r.Outcome != outcomeCanceled }

func (t *Thread) last(match func(r Run) bool) *Run {
	for i := len(t.Runs) - 1; i >= 0; i-- {
		if match(t.Runs[i]) {
			return &t.Runs[i]
		}
	}
	return nil
}

func (t *Thread) Newest() *Run { return t.last(func(r Run) bool { return !r.Apart() }) }

func (t *Thread) Asked() *Run { return t.last(Run.asked) }

func (r Run) Over() bool { return r.State == stateDone }

func (r Run) Answered() bool { return r.Outcome == outcomeAnswer }

func (t *Thread) Approves(ctx context.Context) (bool, error) {
	_, q, err := t.Question(ctx)
	return q.Approval, err
}

func (t *Thread) Question(ctx context.Context) (call string, q tool.Question, err error) {
	r := t.Asked()
	if r == nil {
		return "", q, nil
	}
	err = t.tx.QueryRow(ctx, "select call_id, question from questions where run_id = $1 and answer is null", r.ID).Scan(&call, &q)
	if errors.Is(err, db.ErrNotFound) {
		return "", q, nil
	}
	return call, q, err
}

func (t *Thread) Change(ctx context.Context, q tool.Question) error {
	q.Edition++
	if _, err := t.tx.Exec(ctx, "update questions set question = $2 where run_id = $1 and answer is null", t.Asked().ID, q); err != nil {
		return err
	}
	return t.ShowAgain(ctx)
}

func (t *Thread) ShowAgain(ctx context.Context) error {
	_, err := t.tx.Exec(ctx, "update runs set state = 'asking' where id = $1", t.Asked().ID)
	return err
}

func (t *Thread) Stopped(user string) *Run {
	return cmp.Or(
		t.last(func(r Run) bool { return r.Retry && r.UserID == user }),
		t.last(func(r Run) bool { return r.Retry && r.Belongs(user) }),
		t.last(func(r Run) bool { return r.Retry }),
	)
}

func (t *Thread) StoppedOfBot(user string) bool {
	r := t.Stopped(user)
	return r != nil && r.UserID != user && r.Belongs(user)
}

func (t *Thread) Concerns(user string) bool {
	return t.last(func(r Run) bool { return r.UserID == user && (r.open() || r.Retry) }) != nil
}

func (t *Thread) Repeatable(id string) *Run {
	return t.last(func(r Run) bool { return r.Retry && r.ID == id })
}

func (t *Thread) Others(user string) bool {
	return t.last(func(r Run) bool { return r.UserID != user && (r.open() || r.Retry) }) != nil
}

func (r Run) underWay() bool { return r.State == stateQueued || r.State == stateWorking }

func (t *Thread) Correctable(user string, mentioned bool) *Run {
	return t.last(func(r Run) bool {
		return r.UserID == user && r.kind().Correct && r.underWay() && (r.kind().Changes || !mentioned || r.Direct())
	})
}

func (t *Thread) GiveWay(ctx context.Context) (interrupt []Run, err error) {
	for i := range t.Runs {
		r := &t.Runs[i]
		switch {
		case !r.kind().Yields || r.State != stateAnswered && !r.underWay():
			continue
		case r.underWay():
			r.State, r.Outcome = stateDone, outcomeReplaced
			if _, err := t.tx.Exec(ctx, "update runs set state = 'done', outcome = $2, ended_at = now() where id = $1", r.ID, r.Outcome); err != nil {
				return nil, err
			}
		}
		interrupt = append(interrupt, *r)
	}
	return interrupt, nil
}

func (r Run) Read(ts string) bool { return r.ReadTo() >= ts }

func (t *Thread) Read(ctx context.Context, ts string) (yes bool, err error) {
	if t.last(func(r Run) bool { return r.open() && r.IsMessage() && r.Read(ts) }) != nil {
		return true, nil
	}
	err = t.tx.QueryRow(ctx, "select exists (select 1 from runs where conversation_id = $1 and kind <> all($3) and greatest(source_ts, read_to) >= $2 and outcome <> 'canceled')", t.conversation, ts, NoMessage).Scan(&yes)
	return yes, err
}

func (t *Thread) Unfinished(user string) *Run {
	if own := t.last(func(r Run) bool { return r.UserID == user && r.open() }); own != nil {
		return own
	}
	for i, r := range t.Runs {
		if r.open() {
			return &t.Runs[i]
		}
	}
	return nil
}

func (t *Thread) Status() string {
	for _, r := range t.Runs {
		switch r.State {
		case stateWorking:
			return fmt.Sprintf("I’m still working in this thread, at step %d.", r.Steps+1)
		case stateQueued:
			return "The request in this thread waits for its turn."
		case stateAsking, stateWaiting:
			return OpenQuestion
		case stateAnswered:
			if r.Outcome == outcomeCanceled {
				return "I’m stopping. If I had begun a change, I finish it first."
			}
			return "My answer is ready. Slack has not taken it yet; I keep trying."
		}
	}
	if t.Newest().Retry {
		return "The last request in this thread stopped without an answer. " + retryHint
	}
	return "I’m not working in this thread right now."
}

func (t *Thread) Correct(ctx context.Context, r *Run, by, ts, text string) error {
	_, err := t.tx.Exec(ctx, "insert into corrections (run_id, user_id, source_ts, text) values ($1, $2, $3, $4) on conflict do nothing", r.ID, by, ts, text)
	return err
}

func (t *Thread) Answer(ctx context.Context, r *Run, call string, a tool.Answer) (taken bool, err error) {
	_, q, err := t.Question(ctx)
	if err == nil && q.Holds {
		err = settings.WithinBudget(ctx, t.tx, r.TeamID, r.ChannelID)
	}
	if err != nil {
		return false, err
	}
	tag, err := t.tx.Exec(ctx, "update questions set answer = $3, answered_at = now() where run_id = $1 and $2 in ('', call_id) and answer is null", r.ID, call, a)
	if err != nil || tag.RowsAffected() == 0 {
		return false, err
	}
	_, err = t.tx.Exec(ctx, "update runs set state = 'working' where id = $1", r.ID)
	return err == nil, err
}

func (t *Thread) Cancel(ctx context.Context, r *Run, notice string) (public bool, err error) {
	if r.endsSteering() {
		if err := t.Steer(ctx, false); err != nil {
			return false, err
		}
	}
	public = r.State != stateAnswered && !r.Apart()
	for i := 0; t.Runs[i].ID != r.ID; i++ {
		public = public && t.Runs[i].State == stateDone
	}
	if !public {
		r.State = stateDone
		_, err = t.tx.Exec(ctx, "update runs set state = 'done', outcome = 'canceled', retry = false, ended_at = now() where id = $1", r.ID)
		return false, err
	}
	r.State, r.Outcome = stateAnswered, outcomeCanceled
	_, err = t.tx.Exec(ctx, "update runs set state = 'answered', outcome = 'canceled', answer = $2 where id = $1", r.ID, notice)
	return true, err
}

func (t *Thread) Stop(ctx context.Context, notice string) (stopped []Run, public bool, err error) {
	if err := t.Steer(ctx, false); err != nil {
		return nil, false, err
	}
	for i := range t.Runs {
		r := &t.Runs[i]
		if r.open() {
			told, err := t.Cancel(ctx, r, notice)
			if err != nil {
				return nil, false, err
			}
			public = public || told
			stopped = append(stopped, *r)
		} else if r.Retry {
			if err := t.Drop(ctx, r); err != nil {
				return nil, false, err
			}
		}
	}
	return stopped, public, nil
}

func (t *Thread) Drop(ctx context.Context, r *Run) error {
	if r.endsSteering() {
		if err := t.Steer(ctx, false); err != nil {
			return err
		}
	}
	_, err := t.tx.Exec(ctx, "update runs set retry = false, outcome = 'canceled' where id = $1", r.ID)
	return err
}

func (t *Thread) Again(ctx context.Context, r *Run) error {
	if err := settings.WithinBudget(ctx, t.tx, r.TeamID, r.ChannelID); err != nil {
		return err
	}
	if _, err := t.tx.Exec(ctx, "update runs set retry = false where id = $1", r.ID); err != nil {
		return err
	}
	kind, model, effort := r.Kind, "", ""
	if r.kind().Repeats {
		model, effort = r.Model, r.Effort
	}
	if kind == Steer && !t.Steered {
		kind = Reply
	}
	_, err := t.tx.Exec(ctx, `insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, model, effort)
		select 'retry:' || id, $5, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, $2, $3, $4 from runs where id = $1`,
		r.ID, RetryPrefix+strings.TrimPrefix(r.Request, RetryPrefix), model, effort, kind)
	return err
}

func Find(ctx context.Context, q db.Querier, team, channel, id string) (*Run, error) {
	r, err := db.One[Run](ctx, q, "select "+runColumns+" from runs where team_id = $1 and channel_id = $2 and id::text = $3", team, channel, id)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	return &r, err
}

func (t *Thread) Improvable(id string) bool {
	r := t.Newest()
	return r != nil && r.ID == id && r.State == stateDone && r.Outcome == outcomeAnswer && r.kind().Again
}

func (t *Thread) Improve(ctx context.Context, r *Run, by string, s Start) (kind string, err error) {
	first, err := db.One[Run](ctx, t.tx, "select "+runColumns+" from runs where conversation_id = $1 and source_ts = $2 order by created_at, id limit 1", t.conversation, r.SourceTS)
	if err != nil {
		return "", err
	}
	s.Subject, s.EventKey, s.Kind, s.Text = r.Subject(), improved(r.ID), first.againFor(by), s.Text+first.Request
	if _, _, err := Accept(ctx, t.tx, s); err != nil || s.Model == r.Model {
		return s.Kind, err
	}
	_, err = t.tx.Exec(ctx, "update conversations set model = $2 where id = $1", t.conversation, s.Model)
	return s.Kind, err
}

func improved(id string) string { return "again:" + id }

func (t *Thread) Improved(ctx context.Context, id string) (yes bool, err error) {
	err = t.tx.QueryRow(ctx, "select exists (select 1 from runs where event_key = $1 and outcome <> all($2))", improved(id), []string{outcomeCanceled, outcomeWithheld}).Scan(&yes)
	return yes, err
}

func (t *Thread) Mute(ctx context.Context, on bool) error {
	_, err := t.tx.Exec(ctx, "update conversations set muted = $2 where id = $1", t.conversation, on)
	return err
}

func (t *Thread) Restart(ctx context.Context) (restarted bool, err error) {
	if t.last(func(r Run) bool { return r.State != stateDone }) != nil {
		return false, nil
	}
	_, err = t.tx.Exec(ctx, "update conversations set epoch = epoch + 1, model = '' where id = $1", t.conversation)
	return err == nil, err
}

func (t *Thread) Fork(ctx context.Context, at string, s Start) (conversation string, err error) {
	conversation, created, err := Accept(ctx, t.tx, s)
	if err != nil || !created {
		return conversation, err
	}
	_, err = t.tx.Exec(ctx, `update conversations c set forked_thread = old.thread_ts, forked_ts = $3, private = c.private or old.private
		from conversations old where c.id = $1 and old.id = $2`, conversation, t.conversation, at)
	return conversation, err
}

func (r Run) Unshown() bool {
	return r.Kind == Mention && r.Outcome == outcomeCanceled && r.Answer == ""
}

func Withdraw(ctx context.Context, tx pgx.Tx, s access.Subject) ([]Run, error) {
	if _, err := tx.Exec(ctx, "delete from corrections c using runs r where r.id = c.run_id and r.team_id = $1 and r.channel_id = $2 and c.source_ts = $3 and not c.read", s.Team, s.Channel, s.Source); err != nil {
		return nil, err
	}
	if _, err := Lock(ctx, tx, s); err != nil {
		return nil, err
	}
	withdrawn, err := db.All[Run](ctx, tx, `update runs set retry = false, state = 'done', ended_at = coalesce(ended_at, now()),
		outcome = case when state = 'done' then outcome else 'canceled' end
		where team_id = $1 and channel_id = $2 and $3 in (source_ts, thread_ts) and (state <> 'done' or retry) returning `+runColumns, s.Team, s.Channel, s.Source)
	if err != nil {
		return nil, err
	}
	for _, r := range withdrawn {
		if r.Outcome == outcomeCanceled && r.endsSteering() {
			if _, err := tx.Exec(ctx, "update conversations set steered = false where id = $1", r.ConversationID); err != nil {
				return nil, err
			}
		}
	}
	return withdrawn, nil
}
