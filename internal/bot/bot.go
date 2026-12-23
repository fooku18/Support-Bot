package bot

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/decide"
	"lumi/internal/effect"
	"lumi/internal/keyed"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

type Config struct {
	DB        *db.DB
	Engine    *run.Engine
	Settings  *settings.Store
	Guard     *access.Guard
	Effects   *effect.Store
	Models    *llm.Catalog
	Decider   *decide.Decider
	Ladder    Ladder
	People    *slackapi.People
	Kinds     []settings.Kind
	PublicURL string
	Searches  Searches
	OnCode    func(ctx context.Context, q db.Querier, conversation string) (bool, error)
	Log       *slog.Logger
	Now       func() time.Time
}

type Searches interface {
	Keep(by access.Subject, token string)
	GoOn(in, from access.Subject)
}

type Bot struct {
	Config
	lanes    *keyed.Group
	replies  chan struct{}
	starts   chan struct{}
	clicks   map[string]Action
	forms    map[string]Form
	commands []Command
	sections []Section
	follower Follower
}

func New(ctx context.Context, c Config) *Bot {
	b := &Bot{Config: c, clicks: map[string]Action{}, forms: map[string]Form{}}
	b.replies, b.starts = make(chan struct{}, decisionsAtOnce), make(chan struct{}, decisionsAtOnce)
	b.lanes = keyed.New(ctx, b.handleNext)
	b.OnClick(run.ChoiceAction, b.choose)
	b.OnClick(run.RetryAction, b.tryAgain)
	b.addVotes()
	b.addCommands()
	return b
}

func (b *Bot) Wait() { b.lanes.Wait() }

func (b *Bot) Receive(ctx context.Context, e slackapi.Envelope) (any, error) {
	switch e.Type {
	case "events_api":
		return nil, patiently(ctx, func() error { return b.receiveEvent(ctx, e.Payload) })
	case "interactive":
		return b.receiveInteraction(ctx, e.Payload)
	}
	return nil, nil
}

const (
	storeWithin = 10 * time.Second
	storeAgain  = 250 * time.Millisecond
)

func patiently(ctx context.Context, store func() error) error {
	for end := time.Now().Add(storeWithin); ; {
		err := store()
		if err == nil || db.Refuses(err) || time.Now().After(end) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(storeAgain):
		}
	}
}

func (b *Bot) receiveEvent(ctx context.Context, payload []byte) error {
	var d delivery
	if err := json.Unmarshal(payload, &d); err != nil {
		b.Log.Warn("slack sent an unreadable event; ignored")
		return nil
	}
	self, err := b.Settings.Workspace(ctx, d.TeamID)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	kind, s := d.kind(self), d.subject()
	if wanted, err := b.concerns(ctx, kind, d, s); err != nil || !wanted {
		return err
	}
	id, lane := strings.Join([]string{kind, s.Team, s.Channel, s.Source}, ":"), laneOf(s)
	if kind == kindNew {
		lane = id
	}
	if b.Searches != nil && tokenShape.MatchString(d.Event.ActionToken) {
		b.Searches.Keep(s, d.Event.ActionToken)
	}
	return b.store(ctx, id, lane, payload)
}

const actionToken = "action_token"

var tokenShape = regexp.MustCompile(`^[\x21-\x7e]+$`)

func withoutTokens(payload []byte) ([]byte, error) {
	if !bytes.Contains(payload, []byte(actionToken)) {
		return payload, nil
	}
	var all any
	from := json.NewDecoder(bytes.NewReader(payload))
	from.UseNumber()
	if err := from.Decode(&all); err != nil {
		return nil, err
	}
	dropTokens(all)
	return json.Marshal(all)
}

func dropTokens(value any) {
	switch v := value.(type) {
	case map[string]any:
		delete(v, actionToken)
		for _, inner := range v {
			dropTokens(inner)
		}
	case []any:
		for _, inner := range v {
			dropTokens(inner)
		}
	}
}

func (b *Bot) concerns(ctx context.Context, kind string, d delivery, s access.Subject) (wanted bool, err error) {
	switch kind {
	case "":
		return false, nil
	case kindDeletion:
		return b.takesPart(ctx, s)
	case kindReply:
		wanted, err = b.takesPart(ctx, s)
	case kindNew:
		var channel settings.Channel
		channel, err = b.Settings.Channel(ctx, s.Team, s.Channel)
		wanted = channel.Enabled && channel.NewThreads
	default:
		wanted = true
	}
	if err != nil || !wanted || d.Event.BotID == "" {
		return wanted, err
	}
	trusted, err := b.Settings.Trusts(ctx, s.Team, s.Channel, d.Event.BotID)
	if err == nil && !trusted {
		b.Log.Info("bot message skipped", "reason", "sender_not_trusted", "bot", d.Event.BotID, "channel", s.Channel, "message_ts", s.Source)
	}
	return trusted, err
}

func laneOf(s access.Subject) string { return strings.Join([]string{s.Team, s.Channel, s.Thread}, ":") }

func (b *Bot) takesPart(ctx context.Context, s access.Subject) (known bool, err error) {
	err = b.DB.QueryRow(ctx, `select exists (select 1 from conversations where team_id = $1 and channel_id = $2 and thread_ts = $3)
		or exists (select 1 from slack_events where (lane = $4 or id = $5) and handled_at is null)`, s.Team, s.Channel, s.Thread, laneOf(s), startOf(s)).Scan(&known)
	return known, err
}

func (b *Bot) store(ctx context.Context, id, lane string, payload []byte) error {
	payload, err := withoutTokens(payload)
	if err != nil {
		return err
	}
	if _, err := b.DB.Exec(ctx, "insert into slack_events (id, lane, payload) values ($1, $2, $3) on conflict do nothing", id, lane, payload); err != nil {
		return err
	}
	b.lanes.Wake(lane)
	return nil
}

func (b *Bot) Recover(ctx context.Context) (int, error) {
	rows, err := b.DB.Query(ctx, "select distinct lane from slack_events where handled_at is null")
	if err != nil {
		return 0, err
	}
	lanes, err := pgx.CollectRows(rows, pgx.RowTo[string])
	for _, lane := range lanes {
		b.lanes.Wake(lane)
	}
	return len(lanes), err
}

const (
	maxAttempts      = 5
	patientAttempts  = 15
	tirelessAttempts = 207
)

func (b *Bot) handleNext(ctx context.Context, lane string) bool {
	var id string
	var payload []byte
	var attempts int
	err := b.DB.QueryRow(ctx, "update slack_events set attempts = attempts + 1 where id = (select id from slack_events where lane = $1 and handled_at is null order by seq limit 1) returning id, payload, attempts", lane).Scan(&id, &payload, &attempts)
	if errors.Is(err, db.ErrNotFound) {
		return false
	}
	if err == nil {
		err = crash.Guard(func() error { return b.handle(ctx, id, lane, payload) })
	}
	if err == nil || ctx.Err() != nil {
		return true
	}
	b.Log.Error("slack event failed", "event", id, "attempt", attempts, "error", err)
	most, notice := maxAttempts, noticeRefused
	if late, ok := errors.AsType[undelivered](err); ok {
		most = late.tries
	} else if late, ok := errors.AsType[unconfirmed](err); ok {
		if lane != id {
			b.waitAside(ctx, id)
			return true
		}
		most, notice = patientAttempts, cmp.Or(late.notice, notice)
	}
	if attempts >= most {
		b.Log.Error("slack event given up", "event", id, "attempts", attempts)
		if err := b.giveUp(ctx, id, payload, notice); err != nil {
			b.Log.Error("slack event not closed", "event", id, "error", err)
		}
		return true
	}
	select {
	case <-ctx.Done():
	case <-time.After(max(time.Duration(max(attempts, 1))*time.Second, slacktransport.RetryAfter(err))):
	}
	return true
}

func (b *Bot) waitAside(ctx context.Context, id string) {
	if _, err := b.DB.Exec(ctx, "update slack_events set lane = id where id = $1", id); err != nil {
		b.Log.Error("slack event stays in its thread", "event", id, "error", err)
	}
	b.lanes.Wake(id)
}

func (b *Bot) giveUp(ctx context.Context, id string, payload []byte, notice string) error {
	var d delivery
	var i interaction
	json.Unmarshal(payload, &d)
	json.Unmarshal(payload, &i)
	s, then := d.subject(), Then{}
	s.User = b.sender(ctx, d, s)
	c, clicked := i.click()
	if clicked {
		s = c.Subject
	}
	if clicked || d.Event.Type == "app_mention" {
		then.Tell = notice
	}
	return b.settle(ctx, id, s, func(context.Context, pgx.Tx) (Then, error) { return then, nil })
}

const (
	closedPayload = "{}"

	closed     = "handled_at = now(), payload = '" + closedPayload + "'"
	closeEvent = "update slack_events set " + closed + " where id = $1"
)

type Then struct {
	Lane      string
	Wake      []string
	Interrupt []run.Run
	Seen      bool
	Tell      string
	Say       *Reply
	Do        func(ctx context.Context)
}

type Work func(ctx context.Context, tx pgx.Tx) (Then, error)

func (b *Bot) handle(ctx context.Context, id, lane string, payload []byte) error {
	if string(payload) == closedPayload {
		return nil
	}
	var d delivery
	if err := json.Unmarshal(payload, &d); err != nil {
		return err
	}
	switch d.Type {
	case "block_actions":
		return b.handleClick(ctx, id, payload)
	case typeReply:
		return b.deliver(ctx, id, payload)
	}
	self, err := b.Settings.Workspace(ctx, d.TeamID)
	if err != nil {
		return err
	}
	m := read(d, id, self.BotUserID)
	m.User = b.sender(ctx, d, m.Subject)
	do := Work(nothing)
	switch d.kind(self) {
	case kindJoined:
		err = b.joined(ctx, id, d, self.BotUserID)
	case kindDeletion:
		do = func(ctx context.Context, tx pgx.Tx) (Then, error) { return b.deleted(ctx, tx, m) }
	case kindMention:
		if err = b.awaitInvitation(ctx, m.Team, m.Channel); err == nil {
			do, err = b.message(ctx, m)
		}
	case kindReply, kindNew:
		if lane == id {
			do, err = b.judge(ctx, m)
		} else {
			do, err = b.message(ctx, m)
		}
	}
	if err != nil {
		return err
	}
	return b.within(ctx, id, m.Subject, do, m.unaffordable)
}

func (b *Bot) within(ctx context.Context, id string, s access.Subject, do Work, refused func(notice string) (Then, error)) error {
	err := b.settle(ctx, id, s, do)
	used, over := errors.AsType[*settings.UsedUp](err)
	if !over {
		return err
	}
	b.Log.Info("request refused", "event", id, "reason", used.Scope()+"_budget_used_up", "channel", s.Channel)
	return b.settle(ctx, id, s, func(context.Context, pgx.Tx) (Then, error) { return refused(used.Error()) })
}

func (b *Bot) sender(ctx context.Context, d delivery, s access.Subject) string {
	person := d.Event.User
	if !s.IsBot() || person == "" {
		return s.User
	}
	slack, err := b.Guard.Slack(ctx, s.Team)
	if err != nil {
		return s.User
	}
	if known, ok := b.People.Of(ctx, slack, s.Team, []string{person})[person]; ok && !known.IsBot {
		return person
	}
	return s.User
}

func nothing(context.Context, pgx.Tx) (Then, error) { return Then{}, nil }

func (b *Bot) settle(ctx context.Context, id string, s access.Subject, do Work) error {
	var then Then
	note := Reply{Subject: s, Private: true, Notice: true}
	err := b.DB.Tx(ctx, func(tx pgx.Tx) error {
		then = Then{}
		var open bool
		if err := tx.QueryRow(ctx, "select handled_at is null from slack_events where id = $1 for update", id).Scan(&open); err != nil || !open {
			return err
		}
		var err error
		if then, err = do(ctx, tx); err != nil {
			return err
		}
		if note.Text = then.Tell; note.Text != "" {
			if err := note.queue(ctx, tx); err != nil {
				return err
			}
		}
		if then.Say != nil {
			return then.Say.keep(ctx, tx, id)
		}
		if then.Lane != "" {
			_, err = tx.Exec(ctx, "update slack_events set lane = $2, attempts = 0 where id = $1", id, then.Lane)
			return err
		}
		_, err = tx.Exec(ctx, closeEvent, id)
		return err
	})
	if err != nil {
		return err
	}
	if then.Say != nil {
		b.lanes.Wake(then.Say.lane())
	} else if then.Lane != "" {
		b.lanes.Wake(then.Lane)
	}
	for _, r := range then.Interrupt {
		b.Engine.Interrupt(ctx, r)
	}
	for _, conversation := range then.Wake {
		b.Engine.Wake(conversation)
	}
	if then.Seen {
		if err := b.Guard.Mark(ctx, s, "eyes", true); err != nil {
			b.Log.Warn("correction not marked", "event", id, "error", err)
		}
	}
	if then.Tell != "" {
		b.lanes.Wake(note.lane())
	}
	if then.Do != nil {
		then.Do(ctx)
	}
	return nil
}
