package rig

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
	mu     sync.Mutex
	offset time.Duration
}

func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Now().Add(c.offset)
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
	Elsewhere []string
}

type hosts struct{ r *Rig }

func (h hosts) RoundTrip(req *http.Request) (res *http.Response, err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("the connection broke")
		}
	}()
	switch {
	case req.URL.Host == "files.slack.com":
		out := httptest.NewRecorder()
		h.r.Slack.Files().ServeHTTP(out, req)
		return out.Result(), nil
	case strings.HasPrefix(h.r.Transport.Base, "http://"+req.URL.Host+"/"):
		return http.DefaultTransport.RoundTrip(req)
	}
	h.r.Elsewhere = append(h.r.Elsewhere, req.URL.String())
	return nil, errors.New("no such host: " + req.URL.Host)
}

func New(t testing.TB) *Rig {
	t.Helper()
	slack := fakeslack.New()
	slack.AddUser(fakeslack.User{ID: Requester, Name: "requester"})
	slack.AddUser(fakeslack.User{ID: Colleague, Name: "colleague"})
	slack.AddUser(fakeslack.User{ID: Outsider, Name: "outsider"})
	slack.AddChannel(fakeslack.Channel{ID: Channel, Name: "alerts", Members: []string{fakeslack.BotUser, Requester, Colleague}})
	server := httptest.NewServer(slack.API())
	t.Cleanup(server.Close)
	box, err := secretbox.New(strings.Repeat("0a", 32))
	if err != nil {
		t.Fatal(err)
	}
	r := &Rig{T: t, Slack: slack, DB: dbtest.New(t), Clock: &Clock{}, Transport: &slacktransport.Transport{Base: server.URL + "/api/"}}
	r.Transport.HTTP = &http.Client{Timeout: 30 * time.Second, Transport: hosts{r}}
	r.Settings = settings.New(r.DB, box)
	r.Guard = access.NewGuard(r.Settings, r.Transport, r.Clock.Now)
	var out io.Writer = io.Discard
	if testing.Verbose() {
		out = os.Stderr
	}
	r.Log = slog.New(slog.NewTextHandler(out, nil))
	r.Must(r.Settings.Pair(t.Context(), settings.Workspace{TeamID: fakeslack.TeamID, Name: "E2E", BotUserID: fakeslack.BotUser, BotID: fakeslack.BotID}, fakeslack.BotToken))
	r.Must(r.Settings.SaveChannel(t.Context(), settings.Channel{TeamID: fakeslack.TeamID, ChannelID: Channel, Name: "alerts", Enabled: true}))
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
	deadline := time.Now().Add(patience.For(20 * time.Second))
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("waited in vain for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
