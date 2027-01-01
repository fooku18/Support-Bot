package run

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	askUser       = "ask_user"
	ChoiceAction  = "ask_user_answer"
	ChangeAction  = "change_question"
	mostChoices   = 25
	longestChoice = 75
	mostQuestion  = 3000
	mostShown     = 12000
)

const (
	occupied   = "The question was not asked: another request waits in this thread, and it would have to wait for the answer too. Finish with what you have, and name what is open in your reply."
	unanswered = "Nobody answered this question. A new request in the thread took its place."
)

func (e *Engine) askTool(onCode bool) tool.Tool {
	if onCode {
		return e.asks[1]
	}
	return e.asks[0]
}

func AskUser(now func() time.Time, onCode bool) tool.Tool {
	type option struct {
		Label, Description string
		Recommended        bool
	}
	type input struct {
		Question      string
		Options       []option
		SelectionMode string
		AboutChange   bool
	}
	fields := []schema.Field{
		schema.Need("question", schema.String("The question to ask the user. Should be clear and specific.").Between(1, mostQuestion)),
		schema.May("options", schema.List("Optional choices. If provided, shows a selection list. If omitted, shows a free-text input.", schema.Object(
			schema.Need("label", schema.String("Short display text for this option (1-5 words)")),
			schema.May("description", schema.String("Explanation of what this option means")),
			schema.May("recommended", schema.Bool("Set true on at most one option, the one you would pick, so the host can highlight it. Leave it unset on every option when you have no preference. A display hint only; it does not answer for the user.")),
		))),
		schema.May("selectionMode", schema.String("Controls how many provided options the user can select. Defaults to single_select when options are provided. Requires options.").OneOf("single_select", "multi_select")),
	}
	if onCode {
		fields = append(fields, schema.May("aboutChange", schema.Bool("True when the answer decides what code is changed, such as which of several alternatives to build. Then everybody in the channel can answer, not only the requester.")))
	}
	return tool.Asking(tool.Spec{
		Name:        askUser,
		Description: "Ask the user a question and wait for their response. Use this when you need clarification, want to validate assumptions, or need the user to make a decision between options. Provide options for structured choices (2-4 options), or omit them for open-ended questions. Use selectionMode to choose whether the user can pick one option or multiple options.",
		Public:      true,
		Always:      true,
		Input:       schema.Object(fields...),
	}, func(_ context.Context, r tool.Request, in input) (*tool.Question, error) {
		anyone := r.Steered || onCode && in.AboutChange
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
			return &tool.Question{Text: text, Anyone: anyone}, nil
		}
		return &tool.Question{Text: in.Question, Choices: labels, Anyone: anyone}, nil
	}, func(_ context.Context, r tool.Request, _ input) (tool.Result, error) {
		who := "User"
		if r.Answer.By != r.User {
			who = render.Person(r.Answer.By)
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
		asked = false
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

func (s store) asked(ctx context.Context, r Run, q question) error {
	return s.locked(ctx, r, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "update questions set message_ts = $3 where run_id = $1 and call_id = $2", r.ID, q.CallID, q.MessageTS); err != nil {
			return err
		}
		var now tool.Question
		if err := tx.QueryRow(ctx, "select question from questions where run_id = $1 and call_id = $2", r.ID, q.CallID).Scan(&now); err != nil || now.Edition != q.Question.Edition {
			return err
		}
		_, err := tx.Exec(ctx, "update runs set state = 'waiting' where id = $1 and state = 'asking'", r.ID)
		return err
	})
}

func giveUpQuestion(ctx context.Context, tx pgx.Tx, conversation string) error {
	_, err := tx.Exec(ctx, `with given_up as (
			update runs set state = 'done', outcome = 'unanswered', ended_at = now() where conversation_id = $1 and state in ('asking', 'waiting') returning id
		) insert into tool_results (run_id, call_id, result) select q.run_id, q.call_id, $2::json from questions q join given_up g on g.id = q.run_id where q.answer is null`,
		conversation, tool.Result{Text: unanswered})
	return err
}

func (e *Engine) sendQuestion(ctx context.Context, r Run) error {
	q, err := e.store.unanswered(ctx, r.ID)
	if err != nil {
		return err
	}
	p := post{key: "question:" + r.ID + ":" + q.CallID, event: questionEvent, call: q.CallID, text: q.Question.Text}
	if len(q.Question.Choices) > 0 {
		p.below = []any{render.Buttons(q.CallID, q.buttons(r.ID)...)}
		p.plain = "- " + render.Escape(strings.Join(q.Question.Choices, "\n- "))
	}
	if q.MessageTS == "" {
		q.MessageTS, err = e.post(ctx, r, p)
	} else if err = e.Guard.Update(ctx, r.Subject(), q.MessageTS, p.forms()...); access.PostRefused(err) {
		e.Log.Warn("a question stays as it was shown", "run", r.ID, "error", err)
		err = nil
	}
	if err != nil {
		return err
	}
	return e.store.asked(context.WithoutCancel(ctx), r, q)
}

func (q question) buttons(run string) (all []render.Button) {
	for i, choice := range q.Question.Choices {
		all = append(all, render.Button{Action: fmt.Sprintf("%s:%d:%d", ChoiceAction, i, q.Question.Edition), Text: choice, Value: run + ":" + choice})
	}
	if q.Question.Change != "" {
		all = slices.Insert(all, 1, render.Button{Action: ChangeAction, Text: q.Question.Change, Value: run})
	}
	return all
}

func (e *Engine) showAnswer(ctx context.Context, r Run, q question) {
	if q.MessageTS == "" || len(q.Question.Choices) == 0 {
		return
	}
	chosen := []rune("✓ " + q.Answer.Text)
	shown := render.Show(q.Question.Text)[0]
	err := e.Guard.Update(ctx, r.Subject(), q.MessageTS, access.Message{Text: shown.Text, Blocks: append(shown.Blocks,
		render.Block{"type": "context", "elements": []any{render.Block{"type": "plain_text", "text": string(chosen[:min(len(chosen), 2*longestChoice)])}}},
	)})
	if err != nil && ctx.Err() == nil {
		e.Log.Warn("the buttons of a question stay", "run", r.ID, "error", err)
	}
}
