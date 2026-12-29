package fakeslack

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"testing"
	"time"
)

type router struct {
	slack *Slack
	hosts map[string]http.Handler
	local *url.URL
}

func (r router) RoundTrip(req *http.Request) (*http.Response, error) {
	if r.hosts[req.URL.Host] == nil {
		r.slack.mu.Lock()
		defer r.slack.mu.Unlock()
		r.slack.elsewhere = append(r.slack.elsewhere, req.URL.String())
		return nil, errors.New("no such host: " + req.URL.Host)
	}
	req = req.Clone(req.Context())
	req.Header.Set("X-Fake-Host", req.URL.Hostname())
	req.URL.Scheme, req.URL.Host = r.local.Scheme, r.local.Host
	return http.DefaultTransport.RoundTrip(req)
}

func (s *Slack) Elsewhere() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.elsewhere)
}

func (s *Slack) Client(t testing.TB) *http.Client {
	hosts := map[string]http.Handler{"slack.com": s.API(), "files.slack.com": s.Files(), "wss-primary.slack.com": s.Socket(), "hooks.slack.com": s.Hooks()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hosts[r.Header.Get("X-Fake-Host")].ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
	})
	local, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Timeout: 30 * time.Second, Transport: router{s, hosts, local}}
}
