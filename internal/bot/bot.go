package bot

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/keyed"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

type Config struct {
	DB       *db.DB
	Engine   *run.Engine
	Settings *settings.Store
	Guard    *access.Guard
	Effects  *effect.Store
	Log      *slog.Logger
}

type Bot struct {
	Config
	lanes *keyed.Group
}

func New(ctx context.Context, c Config) *Bot {
	b := &Bot{Config: c}
	b.lanes = keyed.New(ctx, b.handleNext)
	return b
}

func (b *Bot) Wait() { b.lanes.Wait() }

type delivery struct {
	EventID string `json:"event_id"`
	TeamID  string `json:"team_id"`
	Event   event  `json:"event"`
}

type event struct {
	Type     string `json:"type"`
	Subtype  string `json:"subtype"`
	Channel  string `json:"channel"`
	User     string `json:"user"`
	BotID    string `json:"bot_id"`
	Text     string `json:"text"`
	TS       string `json:"ts"`
	ThreadTS string `json:"thread_ts"`
	Inviter  string `json:"inviter"`
}

func (e event) thread() string {
	if e.ThreadTS != "" {
		return e.ThreadTS
	}
	return e.TS
}

func (b *Bot) Receive(ctx context.Context, e slackapi.Envelope) (any, error) {
	if e.Type != "events_api" {
		return nil, nil
	}
	var d delivery
	if err := json.Unmarshal(e.Payload, &d); err != nil || d.EventID == "" {
		b.Log.Warn("slack sent an event without an ID; ignored")
		return nil, nil
	}
	lane := d.TeamID + ":" + d.Event.Channel + ":" + d.Event.thread()
	if _, err := b.DB.Exec(ctx, "insert into slack_events (id, lane, payload) values ($1, $2, $3) on conflict do nothing", d.EventID, lane, e.Payload); err != nil {
		return nil, err
	}
	b.lanes.Wake(lane)
	return nil, nil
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

const maxAttempts = 5

func (b *Bot) handleNext(ctx context.Context, lane string) bool {
	var id string
	var payload []byte
	var attempts int
	err := b.DB.QueryRow(ctx, "update slack_events set attempts = attempts + 1 where id = (select id from slack_events where lane = $1 and handled_at is null order by seq limit 1) returning id, payload, attempts", lane).Scan(&id, &payload, &attempts)
	if errors.Is(err, db.ErrNotFound) {
		return false
	}
	if err == nil {
		err = b.handle(ctx, id, payload)
	}
	if err == nil || ctx.Err() != nil {
		return true
	}
	b.Log.Error("slack event failed", "event", id, "attempt", attempts, "error", err)
	if attempts >= maxAttempts {
		if _, err := b.DB.Exec(ctx, "update slack_events set handled_at = now() where id = $1", id); err != nil {
			b.Log.Error("slack event not closed", "event", id, "error", err)
		}
		return true
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Duration(attempts) * time.Second):
	}
	return true
}

func (b *Bot) handle(ctx context.Context, id string, payload []byte) error {
	var d delivery
	if err := json.Unmarshal(payload, &d); err != nil {
		return err
	}
	switch d.Event.Type {
	case "member_joined_channel":
		if err := b.joined(ctx, d); err != nil {
			return err
		}
	case "app_mention":
		if err := b.awaitInvitation(ctx, d.TeamID, d.Event.Channel); err != nil {
			return err
		}
	}
	conversation := ""
	err := b.DB.Tx(ctx, func(tx pgx.Tx) error {
		if d.Event.Type == "app_mention" && d.Event.User != "" {
			var created bool
			var err error
			conversation, created, err = run.Accept(ctx, tx, request(d))
			if err != nil {
				return err
			}
			if created {
				b.Log.Info("run accepted", "event", id, "conversation", conversation)
			}
		}
		_, err := tx.Exec(ctx, "update slack_events set handled_at = now() where id = $1", id)
		return err
	})
	if err == nil && conversation != "" {
		b.Engine.Wake(conversation)
	}
	return err
}

func request(d delivery) run.Start {
	return run.Start{
		Subject:  access.Subject{Team: d.TeamID, Channel: d.Event.Channel, Thread: d.Event.thread(), User: d.Event.User, Source: d.Event.TS},
		EventKey: "message:" + d.TeamID + ":" + d.Event.Channel + ":" + d.Event.TS,
		Text:     strings.TrimSpace(d.Event.Text),
	}
}
