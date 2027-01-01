package run

import (
	"context"
	"errors"
	"hash/crc32"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

const (
	FoldAction = "fold_details"

	foldEvery    = 5 * time.Second
	mostInAPass  = 50
	longestPause = time.Hour
	foldsWithin  = 24 * time.Hour

	longestLine = 150
	leastAnswer = 40
	foldedRetry = "Stopped, then tried again"
)

type edits [64]sync.Mutex

func (e *edits) hold(run string) (release func()) {
	one := &e[crc32.ChecksumIEEE([]byte(run))%uint32(len(e))]
	one.Lock()
	return one.Unlock
}

type outdated struct {
	Run       string         `db:"run_id"`
	Call      string         `db:"call_id"`
	MessageTS string         `db:"message_ts"`
	Answer    string         `db:"answer"`
	Notice    bool           `db:"notice"`
	Question  *tool.Question `db:"question"`
	Given     *tool.Answer   `db:"given"`
	Plan      *struct {
		Goal string `json:"goal"`
	} `db:"plan"`
	Confirmed bool `db:"confirmed"`
}

const whatIsOutdated = `with recursive tries as (
		select id, event_key from runs where id = $1
		union all select r.id, r.event_key from tries t join runs r on r.id = case when t.event_key like 'retry:%' then substr(t.event_key, 7)::uuid end
	), old as (
		select r.id as run_id, '' as call_id, r.answer_ts as message_ts, r.answer, r.outcome <> 'answer' as notice,
			null::json as question, null::jsonb as given, null::json as plan, false as confirmed
		from runs r where r.conversation_id = $2 and r.state = 'done' and r.answer_ts <> '' and (
			r.outcome in ('stopped', 'failed') and r.id in (select id from tries where id <> $1)
			or r.outcome = 'answer' and r.published <> '{}' and not exists (select 1 from unnest(r.published) as one (project) where not exists (
				select 1 from runs o where o.conversation_id = r.conversation_id and (o.created_at, o.id) > (r.created_at, r.id)
					and o.state = 'done' and o.outcome = 'answer' and o.answer_ts <> '' and one.project = any(o.published))))
		union all
		select q.run_id, q.call_id, q.message_ts, '', false, q.question, q.answer, p.plan, p.confirmed_at is not null
		from questions q left join plans p using (run_id, call_id) where q.run_id = $1 and q.answer is not null and q.message_ts <> ''
	) select run_id::text, call_id, message_ts, answer, notice, question, given, plan, confirmed from old
	where exists (select 1 from work_begun where conversation_id = $2) and not exists (select 1 from folds f where f.run_id = old.run_id and f.call_id = old.call_id)`

func planFolds(ctx context.Context, tx pgx.Tx, r Run, now time.Time) error {
	if r.Outcome != outcomeAnswer || r.AnswerTS == "" {
		return nil
	}
	all, err := db.All[outdated](ctx, tx, whatIsOutdated, r.ID, r.ConversationID)
	if err != nil {
		return err
	}
	for _, o := range all {
		if _, err := tx.Exec(ctx, `insert into folds (run_id, call_id, conversation_id, message_ts, line, by_user, created_at, due_at) values ($1, $2, $3, $4, $5, $6, $7, $7) on conflict do nothing`,
			o.Run, o.Call, r.ConversationID, o.MessageTS, o.line(), r.UserID, now); err != nil {
			return err
		}
	}
	return nil
}

func (o outdated) line() string {
	if o.Notice {
		return foldedRetry
	}
	if o.Question == nil {
		return cutTo(longestLine, "Replaced: ", render.FirstLine(o.Answer))
	}
	who := render.Person(o.Given.By)
	if o.Question.Plan && o.Plan != nil && o.Plan.Goal != "" {
		if o.Confirmed {
			return cutTo(longestLine, "✓ Plan confirmed by "+who+": ", render.Flat(o.Plan.Goal))
		}
		return cutTo(longestLine, "Plan changed: ", render.Flat(o.Plan.Goal))
	}
	asked, given, between := render.FirstLine(o.Question.Text), render.Flat(o.Given.Text), " ✓ "+who+": "
	room := longestLine - utf8.RuneCountInString(between)
	given = render.Clip(given, max(leastAnswer, room-utf8.RuneCountInString(asked)))
	return render.Escape(render.Clip(asked, room-utf8.RuneCountInString(given))) + between + render.Escape(given)
}

func cutTo(most int, before, text string) string {
	return before + render.Escape(render.Clip(text, most-utf8.RuneCountInString(before)))
}

type fold struct {
	Run       string    `db:"run_id"`
	Call      string    `db:"call_id"`
	Team      string    `db:"team_id"`
	Channel   string    `db:"channel_id"`
	Thread    string    `db:"thread_ts"`
	By        string    `db:"by_user"`
	MessageTS string    `db:"message_ts"`
	Line      string    `db:"line"`
	CreatedAt time.Time `db:"created_at"`
	Tries     int       `db:"tries"`
}

func (f fold) message() access.Message {
	value := f.Run
	if f.Call != "" {
		value += ":" + f.Call
	}
	return access.Message{Text: f.Line, Blocks: []any{render.Beside(f.Line, render.Button{Action: FoldAction, Text: "Details", Value: value})}}
}

func (e *Engine) TendFolds(ctx context.Context) {
	for ctx.Err() == nil {
		if err := e.Fold(ctx); err != nil && ctx.Err() == nil {
			e.Log.Error("outdated messages not folded", "error", err)
		}
		e.Sleep(ctx, foldEvery)
	}
}

func (e *Engine) Fold(ctx context.Context) error {
	due, err := db.All[fold](ctx, e.DB, `select f.run_id::text, f.call_id, r.team_id, r.channel_id, r.thread_ts, f.by_user, f.message_ts, f.line, f.created_at, f.tries
		from folds f join runs r on r.id = f.run_id where f.due_at <= $1 order by f.created_at, f.message_ts limit $2`, e.Now(), mostInAPass)
	if err != nil {
		return err
	}
	for _, f := range due {
		if err := e.fold(ctx, f); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) fold(ctx context.Context, f fold) error {
	defer e.edits.hold(f.Run)()
	var due bool
	if err := e.DB.QueryRow(ctx, "select due_at is not null from folds where run_id = $1 and call_id = $2", f.Run, f.Call).Scan(&due); err != nil || !due {
		if errors.Is(err, db.ErrNotFound) {
			return nil
		}
		return err
	}
	err := e.Guard.Update(ctx, access.Subject{Team: f.Team, Channel: f.Channel, Thread: f.Thread, User: f.By}, f.MessageTS, f.message())
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	kept := context.WithoutCancel(ctx)
	if err == nil {
		_, err = e.DB.Exec(kept, "update folds set folded_at = $3, due_at = null where run_id = $1 and call_id = $2", f.Run, f.Call, e.Now())
		return err
	}
	pause := max(min(time.Minute<<min(f.Tries, 6), longestPause), slacktransport.RetryAfter(err))
	next := new(e.Now().Add(pause))
	if access.IsDenied(err) || access.PostRefused(err) || next.Sub(f.CreatedAt) > foldsWithin {
		next = nil
	}
	e.Log.Warn("an outdated message is not folded", "run", f.Run, "call", f.Call, "error", err, "tries", f.Tries+1, "again", next != nil)
	_, err = e.DB.Exec(kept, "update folds set tries = tries + 1, due_at = $3 where run_id = $1 and call_id = $2", f.Run, f.Call, next)
	return err
}

func (s store) folded(ctx context.Context, run string) (yes bool, err error) {
	err = s.db.QueryRow(ctx, "select exists (select 1 from folds where run_id = $1 and call_id = '' and folded_at is not null)", run).Scan(&yes)
	return yes, err
}

func Folded(ctx context.Context, q db.Querier, team, channel, thread string) (map[string]string, error) {
	type old struct {
		MessageTS string         `db:"message_ts"`
		Answer    string         `db:"answer"`
		Question  *tool.Question `db:"question"`
	}
	all, err := db.All[old](ctx, q, `select f.message_ts, r.answer, q.question from conversations c join folds f on f.conversation_id = c.id join runs r on r.id = f.run_id
		left join questions q on q.run_id = f.run_id and q.call_id = f.call_id where c.team_id = $1 and c.channel_id = $2 and c.thread_ts = $3`, team, channel, thread)
	out := make(map[string]string, len(all))
	for _, one := range all {
		out[one.MessageTS] = one.Answer
		if one.Question != nil {
			out[one.MessageTS] = one.Question.Text
		}
	}
	return out, err
}

type Details struct {
	Text     string
	Answer   *tool.Answer
	Requests []MergeRequest
}

type MergeRequest struct {
	Project string `db:"project"`
	Number  int64  `db:"iid"`
	URL     string `db:"url"`
}

func DetailsOf(ctx context.Context, q db.Querier, s access.Subject, value string) (*Details, error) {
	run, call, _ := strings.Cut(value, ":")
	type old struct {
		Conversation string         `db:"conversation_id"`
		Answer       string         `db:"answer"`
		Question     *tool.Question `db:"question"`
		Given        *tool.Answer   `db:"given"`
	}
	one, err := db.One[old](ctx, q, `select r.conversation_id::text, r.answer, q.question, q.answer as given from folds f join runs r on r.id = f.run_id
		left join questions q on q.run_id = f.run_id and q.call_id = f.call_id
		where f.run_id::text = $1 and f.call_id = $2 and r.team_id = $3 and r.channel_id = $4 and r.thread_ts = $5`, run, call, s.Team, s.Channel, s.Thread)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := &Details{Text: one.Answer, Answer: one.Given}
	if one.Question != nil {
		out.Text = one.Question.Text
		if choices := one.Question.Choices; len(choices) > 0 {
			out.Text += "\n\n- " + strings.Join(choices, "\n- ")
		}
	}
	out.Requests, err = db.All[MergeRequest](ctx, q, "select project, iid, url from publications where conversation_id = $1 and iid <> 0 order by project, iid", one.Conversation)
	return out, err
}
