package rig

import (
	"context"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/effect"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/slacktransport"
)

const (
	Channel   = "C0E2EC0001"
	Requester = "U0E2EP0001"
	Colleague = "U0E2EP0002"
	Outsider  = "U0E2EP0003"
)

type Clock struct {
	mu      sync.Mutex
	offset  time.Duration
	stopped time.Time
}

func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.stopped.IsZero() {
		return c.stopped.Add(c.offset)
	}
	return time.Now().Add(c.offset)
}

func (c *Clock) StopAt(moment time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stopped, c.offset = moment, 0
}

func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.offset += d
}

func (c *Clock) Sleep(ctx context.Context, d time.Duration) {
	c.Advance(d)
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Millisecond):
	}
}

type Rig struct {
	T         testing.TB
	Slack     *fakeslack.Slack
	DB        *db.DB
	Settings  *settings.Store
	Transport *slacktransport.Transport
	Guard     *access.Guard
	Clock     *Clock
	Log       *slog.Logger
	journal   Journal
	working   sync.Map
}

func New(t testing.TB) *Rig {
	t.Helper()
	slack := fakeslack.New()
	slack.Watch(t)
	slack.AddUser(fakeslack.User{ID: Requester, Name: "requester"})
	slack.AddUser(fakeslack.User{ID: Colleague, Name: "colleague"})
	slack.AddUser(fakeslack.User{ID: Outsider, Name: "outsider"})
	slack.AddChannel(fakeslack.Channel{ID: Channel, Name: "alerts", Members: []string{fakeslack.BotUser, Requester, Colleague}})
	box, err := secretbox.New(strings.Repeat("0a", 32))
	if err != nil {
		t.Fatal(err)
	}
	r := &Rig{T: t, Slack: slack, DB: dbtest.New(t), Clock: &Clock{}, Transport: &slacktransport.Transport{HTTP: slack.Client(t), Base: slacktransport.DefaultBase}}
	r.Settings = settings.New(r.DB, box)
	r.Settings.Now = r.Clock.Now
	out := io.Writer(&r.journal)
	if testing.Verbose() {
		out = io.MultiWriter(out, os.Stderr)
	}
	r.Log = slog.New(slog.NewTextHandler(out, nil))
	r.Guard = access.NewGuard(r.Settings, effect.New(r.DB, r.Clock.Now), r.Transport, r.Log, r.Clock.Now)
	r.Must(Pair(t.Context(), r.Settings))
	r.Must(TurnOn(t.Context(), r.Settings, Channel, "alerts"))
	return r
}

func (r *Rig) Must(err error) {
	r.T.Helper()
	if err != nil {
		r.T.Fatal(err)
	}
}

func (r *Rig) Ask(user, thread, text string) access.Subject {
	ts := r.Slack.Send(fakeslack.Draft{User: user, Channel: Channel, Thread: thread, Text: text})
	if thread == "" {
		thread = ts
	}
	return access.Subject{Team: fakeslack.TeamID, Channel: Channel, Thread: thread, User: user, Source: ts}
}

func (r *Rig) Begin(s access.Subject) (conversation, run string) {
	r.T.Helper()
	r.Must(r.DB.QueryRow(r.T.Context(), "insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) returning id", s.Team, s.Channel, s.Thread).Scan(&conversation))
	r.Must(r.DB.QueryRow(r.T.Context(), "insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request) values ($1, 'mention', $2, $3, $4, $5, $6, $1, 'go') returning id",
		s.Source, conversation, s.Team, s.Channel, s.Thread, s.User).Scan(&run))
	return conversation, run
}

func (r *Rig) Own(thread string) []fakeslack.Message {
	var out []fakeslack.Message
	for _, m := range r.Slack.Thread(Channel, thread) {
		if m.FromApp() && !m.Deleted {
			out = append(out, m)
		}
	}
	return out
}

func Eventually(t testing.TB, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(patience.For(90 * time.Second))
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("waited in vain for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
