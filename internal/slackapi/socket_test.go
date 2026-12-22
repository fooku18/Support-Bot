package slackapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

type local struct{ host string }

func (l local) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.URL.Scheme, r.URL.Host = "http", l.host
	return http.DefaultTransport.RoundTrip(r)
}

func TestEventsAreTakenInOrder(t *testing.T) {
	spec.Covers(t, "CTL-37")
	slack := fakeslack.New()
	slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester"})
	slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}})
	mux := http.NewServeMux()
	mux.Handle("/api/", slack.API())
	mux.Handle("/", slack.Socket())
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	var sent []string
	for i := range 20 {
		sent = append(sent, slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Text: fmt.Sprint(i)}))
	}
	var mu sync.Mutex
	var taken []string
	socket := &slackapi.Socket{
		Transport: &slacktransport.Transport{HTTP: &http.Client{Transport: local{address.Host}}, Base: server.URL + "/api/"},
		AppToken:  fakeslack.AppToken, Connected: func(bool) {}, Log: slog.New(slog.DiscardHandler),
		Handle: func(_ context.Context, e slackapi.Envelope) (any, error) {
			var payload struct{ Event struct{ TS string } }
			if err := json.Unmarshal(e.Payload, &payload); err != nil {
				return nil, err
			}
			mu.Lock()
			first := len(taken) == 0
			mu.Unlock()
			if first {
				time.Sleep(50 * time.Millisecond)
			}
			mu.Lock()
			defer mu.Unlock()
			taken = append(taken, payload.Event.TS)
			return nil, nil
		},
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		socket.Run(ctx)
		close(done)
	}()
	rig.Eventually(t, "the acknowledgements", func() bool { return slack.Unacknowledged() == 0 })
	cancel()
	<-done
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(taken, sent) {
		t.Fatalf("taken in the order %v, sent in the order %v", taken, sent)
	}
}
