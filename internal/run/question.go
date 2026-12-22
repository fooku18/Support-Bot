package run

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
)

const (
	ChoiceAction  = "ask_user_answer"
	questionEvent = "lumi_question"
	mostChoices   = 25
	longestChoice = 75
	mostQuestion  = 3000
	mostShown     = 12000
)

const (
	occupied   = "The question was not asked: another request waits in this thread, and it would have to wait for the answer too. Finish with what you have, and name what is open in your reply."
	unanswered = "Nobody answered this question. A new request in the thread took its place."
)

func AskUser(now func() time.Time) tool.Tool {
	type option struct {
		Label, Description string
		Recommended        bool
	}
	type input struct {
		Question      string
		Options       []option
		SelectionMode string
	}
	return tool.Asking(tool.Spec{
		Name:        "ask_user",
		Description: "Ask the user a question and wait for their response. Use this when you need clarification, want to validate assumptions, or need the user to make a decision between options. Provide options for structured choices (2-4 options), or omit them for open-ended questions. Use selectionMode to choose whether the user can pick one option or multiple options.",
		Public:      true,
		Input: schema.Object(
			schema.Need("question", schema.String("The question to ask the user. Should be clear and specific.").Between(1, mostQuestion)),
			schema.May("options", schema.List("Optional choices. If provided, shows a selection list. If omitted, shows a free-text input.", schema.Object(
				schema.Need("label", schema.String("Short display text for this option (1-5 words)")),
				schema.May("description", schema.String("Explanation of what this option means")),
				schema.May("recommended", schema.Bool("Set true on at most one option, the one you would pick, so the host can highlight it. Leave it unset on every option when you have no preference. A display hint only; it does not answer for the user.")),
			))),
			schema.May("selectionMode", schema.String("Controls how many provided options the user can select. Defaults to single_select when options are provided. Requires options.").OneOf("single_select", "multi_select")),
		),
	}, func(_ context.Context, _ tool.Request, in input) (*tool.Question, error) {
		if in.SelectionMode != "" && len(in.Options) == 0 {
			return nil, errors.New("selectionMode requires options")
		}
		var labels []string
		for _, o := range in.Options {
			if label := strings.TrimSpace(o.Label); label != "" {
				labels = append(labels, label)
			}
		}
		tooLong := func(label string) bool { return utf8.RuneCountInString(label) > longestChoice }
		if in.SelectionMode == "multi_select" || len(labels) > mostChoices || slices.ContainsFunc(labels, tooLong) {
			text := in.Question + "\n\n- " + strings.Join(labels, "\n- ")
			if utf8.RuneCountInString(text) > mostShown {
				return nil, fmt.Errorf("the question and its options have more than %d characters together; shorten the options", mostShown)
			}
			return &tool.Question{Text: text}, nil
		}
		return &tool.Question{Text: in.Question, Choices: labels}, nil
	}, func(_ context.Context, r tool.Request, _ input) (tool.Result, error) {
		who := "User"
		if r.Answer.By != r.User {
			who = "<@" + r.Answer.By + ">"
		}
		return tool.Result{Text: fmt.Sprintf("%s answered: %s\nCurrent time: %s.", who, r.Answer.Text, now().UTC().Format("2006-01-02T15:04Z"))}, nil
	})
}

type question struct {
	CallID    string        `db:"call_id"`
	Question  tool.Question `db:"question"`
	MessageTS string        `db:"message_ts"`
	Answer    *tool.Answer  `db:"answer"`
}

func (s store) question(ctx context.Context, run, call string) (question, error) {
	q, err := db.One[question](ctx, s.db, "select call_id, question, message_ts, answer from questions where run_id = $1 and call_id = $2", run, call)
	if errors.Is(err, db.ErrNotFound) {
		return question{}, nil
	}
	return q, err
}

func (s store) unanswered(ctx context.Context, run string) (question, error) {
	q, err := db.One[question](ctx, s.db, "select call_id, question, message_ts, answer from questions where run_id = $1 and answer is null", run)
	if errors.Is(err, db.ErrNotFound) {
		return q, errMoved
	}
	return q, err
}

func (s store) ask(ctx context.Context, r Run, call string, q tool.Question) (asked bool, err error) {
	err = s.locked(ctx, r, func(tx pgx.Tx) error {
		var others bool
		if err := tx.QueryRow(ctx, "select exists (select 1 from runs where conversation_id = $1 and id <> $2 and state <> 'done')", r.ConversationID, r.ID).Scan(&others); err != nil || others {
			return err
		}
		asked = true
		if _, err := tx.Exec(ctx, "insert into questions (run_id, call_id, question) values ($1, $2, $3)", r.ID, call, q); err != nil {
			return err
		}
		return moved(tx.Exec(ctx, "update runs set state = 'asking', worked_ms = $2 where id = $1 and state = 'working'", r.ID, r.worked.Milliseconds()))
	})
	return asked, err
}

func (s store) asked(ctx context.Context, r Run, call, ts string) error {
	return s.locked(ctx, r, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "update questions set message_ts = $3 where run_id = $1 and call_id = $2", r.ID, call, ts); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update runs set state = 'waiting' where id = $1 and state = 'asking'", r.ID)
		return err
	})
}

func giveUpQuestion(ctx context.Context, tx pgx.Tx, conversation string) error {
	_, err := tx.Exec(ctx, `with given_up as (
			update runs set state = 'done', outcome = 'unanswered', ended_at = now() where conversation_id = $1 and state in ('asking', 'waiting') returning id
		) insert into tool_results (run_id, call_id, result) select q.run_id, q.call_id, $2::jsonb from questions q join given_up g on g.id = q.run_id where q.answer is null`,
		conversation, tool.Result{Text: unanswered})
	return err
}

type questionKey struct {
	RunID  string `json:"run_id"`
	CallID string `json:"call_id"`
}

func (e *Engine) sendQuestion(ctx context.Context, r Run) error {
	q, err := e.store.unanswered(ctx, r.ID)
	if err != nil {
		return err
	}
	key := questionKey{r.ID, q.CallID}
	raw, err := json.Marshal(key)
	if err != nil {
		return err
	}
	m := access.Message{Text: q.Question.Text, Blocks: []any{render.Markdown(q.Question.Text)}, Metadata: &slackapi.Metadata{EventType: questionEvent, EventPayload: raw}}
	if len(q.Question.Choices) > 0 {
		var buttons []render.Button
		for i, choice := range q.Question.Choices {
			buttons = append(buttons, render.Button{Action: fmt.Sprintf("%s:%d", ChoiceAction, i), Text: choice, Value: r.ID + ":" + choice})
		}
		m.Blocks = append(m.Blocks, render.Buttons(q.CallID, buttons...))
	}
	sent, err := e.once(ctx, "question:"+r.ID+":"+q.CallID,
		func(ctx context.Context) (posted, error) {
			ts, err := e.Guard.Post(ctx, r.subject(), m)
			return posted{TS: ts}, err
		},
		func(ctx context.Context, started time.Time) (effect.Finding, any, error) {
			return e.look(ctx, r, started, func(m slackapi.Message) (posted, bool) {
				var found questionKey
				json.Unmarshal(m.Metadata.EventPayload, &found)
				return posted{TS: m.TS}, m.Metadata.EventType == questionEvent && found == key
			})
		})
	if err != nil {
		return err
	}
	return e.store.asked(context.WithoutCancel(ctx), r, q.CallID, sent.TS)
}

func (e *Engine) showAnswer(ctx context.Context, r Run, q question) {
	if q.MessageTS == "" || len(q.Question.Choices) == 0 {
		return
	}
	chosen := []rune("✓ " + q.Answer.Text)
	err := e.Guard.Update(ctx, r.subject(), q.MessageTS, access.Message{Text: q.Question.Text, Blocks: []any{
		render.Markdown(q.Question.Text),
		render.Block{"type": "context", "elements": []any{render.Block{"type": "plain_text", "text": string(chosen[:min(len(chosen), 2*longestChoice)])}}},
	}})
	if err != nil && ctx.Err() == nil {
		e.Log.Warn("the buttons of a question stay", "run", r.ID, "error", err)
	}
}
