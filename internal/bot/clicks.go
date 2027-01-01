package bot

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/tool"
)

type Click struct {
	access.Subject
	Trigger string
	Message string
	Action  string
	Block   string
	Value   string
}

type Action func(ctx context.Context, tx pgx.Tx, c Click) (Then, error)

const formTime = 2500 * time.Millisecond

func (b *Bot) OnClick(action string, do Action) { b.clicks[action] = do }

type interaction struct {
	Type      string              `json:"type"`
	TriggerID string              `json:"trigger_id"`
	Team      struct{ ID string } `json:"team"`
	User      struct{ ID string } `json:"user"`
	Channel   struct{ ID string } `json:"channel"`
	Container struct {
		MessageTS string `json:"message_ts"`
		ThreadTS  string `json:"thread_ts"`
		Private   bool   `json:"is_ephemeral"`
	} `json:"container"`
	Message struct {
		ThreadTS string `json:"thread_ts"`
	} `json:"message"`
	Actions []struct {
		ActionID string `json:"action_id"`
		BlockID  string `json:"block_id"`
		Value    string `json:"value"`
	} `json:"actions"`
	View struct {
		CallbackID string `json:"callback_id"`
		Metadata   string `json:"private_metadata"`
		State      struct {
			Values map[string]map[string]Entry `json:"values"`
		} `json:"state"`
	} `json:"view"`
}

func (i interaction) click() (Click, bool) {
	if i.Type != "block_actions" || len(i.Actions) == 0 || i.TriggerID == "" {
		return Click{}, false
	}
	a, thread := i.Actions[0], cmp.Or(i.Container.ThreadTS, i.Message.ThreadTS)
	if thread == "" && !i.Container.Private {
		thread = i.Container.MessageTS
	}
	return Click{
		Subject: access.Subject{Team: i.Team.ID, Channel: i.Channel.ID, Thread: thread, User: i.User.ID},
		Trigger: i.TriggerID, Message: i.Container.MessageTS, Action: a.ActionID, Block: a.BlockID, Value: a.Value,
	}, true
}

func (b *Bot) action(c Click) Action {
	name, _, _ := strings.Cut(c.Action, ":")
	return b.clicks[name]
}

func (b *Bot) receiveInteraction(ctx context.Context, payload []byte) (any, error) {
	var i interaction
	if err := json.Unmarshal(payload, &i); err != nil {
		b.Log.Warn("slack sent an unreadable interaction; ignored")
		return nil, nil
	}
	if c, ok := i.click(); ok && b.action(c) != nil {
		id := "click:" + c.Trigger
		return nil, patiently(ctx, func() error { return b.store(ctx, id, id, payload) })
	}
	form, known := b.forms[i.View.CallbackID]
	if i.Type != "view_submission" || !known {
		b.Log.Info("interaction ignored", "type", i.Type)
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, formTime)
	defer cancel()
	return b.submit(ctx, form, i)
}

func (b *Bot) handleClick(ctx context.Context, id string, payload []byte) error {
	var i interaction
	if err := json.Unmarshal(payload, &i); err != nil {
		return err
	}
	c, _ := i.click()
	do := b.action(c)
	_, err := b.Guard.DuringRun(ctx, c.Subject)
	if access.IsDenied(err) || do == nil {
		b.Log.Info("click refused", "event", id, "action", c.Action, "reason", err)
		return b.settle(ctx, id, c.Subject, func(context.Context, pgx.Tx) (Then, error) {
			return says(cmp.Or(refusal(c.Subject, err), noticeRefused))
		})
	}
	if err != nil {
		return err
	}
	return b.within(ctx, id, c.Subject, func(ctx context.Context, tx pgx.Tx) (Then, error) { return do(ctx, tx, c) }, says)
}

func waiting(ctx context.Context, tx pgx.Tx, s access.Subject, id string) (t *run.Thread, notice string, err error) {
	t, err = run.Lock(ctx, tx, s)
	if err != nil {
		return t, "", err
	}
	if t == nil || t.Asked() == nil || t.Asked().ID != id {
		return t, noticeOld, nil
	}
	_, q, err := t.Question(ctx)
	if err == nil && !q.Takes(s.User, t.Asked().UserID) {
		notice = noticeAnswer
	}
	return t, notice, err
}

func (b *Bot) choose(ctx context.Context, tx pgx.Tx, c Click) (Then, error) {
	id, choice, _ := strings.Cut(c.Value, ":")
	t, notice, err := waiting(ctx, tx, c.Subject, id)
	if err != nil || notice != "" {
		return Then{Tell: notice}, err
	}
	call, q, err := t.Question(ctx)
	if err != nil {
		return Then{}, err
	}
	if call == c.Block && choice == q.Press && !strings.HasSuffix(c.Action, fmt.Sprint(":", q.Edition)) {
		return Then{Tell: outdatedCard, Wake: []string{t.Asked().ConversationID}}, t.ShowAgain(ctx)
	}
	taken, err := t.Answer(ctx, t.Asked(), c.Block, tool.Answer{By: c.User, Text: choice, Pressed: true})
	if err != nil || !taken {
		return Then{Tell: noticeOld}, err
	}
	return Then{Interrupt: []run.Run{*t.Asked()}}, nil
}

func (b *Bot) tryAgain(ctx context.Context, tx pgx.Tx, c Click) (Then, error) {
	t, err := run.Lock(ctx, tx, c.Subject)
	if err != nil {
		return Then{}, err
	}
	if t == nil || t.Repeatable(c.Value) == nil {
		return says(noticeNoRetry)
	}
	if t.Asked() != nil {
		return says(run.OpenQuestion)
	}
	return b.again(ctx, t, t.Repeatable(c.Value), c.User)
}
