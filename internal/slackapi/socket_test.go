package slackapi_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

const (
	channel = "C0E2EC0001"
	person  = "U0E2EP0001"
)

func listen(t *testing.T, handle func(ctx context.Context, e slackapi.Envelope) (any, error)) *fakeslack.Slack {
	t.Helper()
	slack := fakeslack.New()
	slack.AddUser(fakeslack.User{ID: person, Name: "person"})
	slack.AddChannel(fakeslack.Channel{ID: channel, Name: "alerts", Members: []string{fakeslack.BotUser, person}})
	socket := &slackapi.Socket{
		Transport: &slacktransport.Transport{HTTP: slack.Client(t), Base: slacktransport.DefaultBase},
		AppToken:  fakeslack.AppToken, Handle: handle, Connected: func(bool) {}, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		socket.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	rig.Eventually(t, "the connection", slack.Connected)
	return slack
}

func text(e slackapi.Envelope) string {
	var p struct{ Event struct{ Text string } }
	json.Unmarshal(e.Payload, &p)
	return p.Event.Text
}

func TestEventsAreHandledInOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-2")
	var mu sync.Mutex
	var got []string
	slack := listen(t, func(_ context.Context, e slackapi.Envelope) (any, error) {
		if text(e) == "first" {
			time.Sleep(100 * time.Millisecond)
		}
		mu.Lock()
		defer mu.Unlock()
		got = append(got, text(e))
		return nil, nil
	})
	for i, say := range []string{"first", "second", "third"} {
		slack.Send(fakeslack.Draft{User: person, Channel: channel, Text: say})
		rig.Eventually(t, "the delivery", func() bool { return slack.Delivered() == i+1 })
	}
	rig.Eventually(t, "three events", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(got) == 3
	})
	if want := []string{"first", "second", "third"}; !slices.Equal(got, want) {
		t.Fatalf("handled %v, want %v", got, want)
	}
}

func TestAClickOutlivesTheConnection(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-3")
	started := make(chan struct{})
	var finished atomic.Bool
	slack := listen(t, func(ctx context.Context, e slackapi.Envelope) (any, error) {
		if e.Type != "interactive" {
			return nil, nil
		}
		close(started)
		select {
		case <-ctx.Done():
		case <-time.After(300 * time.Millisecond):
			finished.Store(true)
		}
		return nil, ctx.Err()
	})
	ts := slack.Send(fakeslack.Draft{User: person, Channel: channel, Text: "hello"})
	slack.Click(person, channel, ts, fakeslack.Button{ActionID: "try", Text: "Try again"})
	<-started
	slack.Cut()
	rig.Eventually(t, "the end of the click", finished.Load)
}
