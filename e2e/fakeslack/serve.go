package fakeslack

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

type router struct{ local *url.URL }

func (r router) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.Header.Set("X-Fake-Host", req.URL.Hostname())
	req.URL.Scheme, req.URL.Host = r.local.Scheme, r.local.Host
	return http.DefaultTransport.RoundTrip(req)
}

func (s *Slack) Client(t testing.TB) *http.Client {
	hosts := map[string]http.Handler{"slack.com": s.API(), "files.slack.com": s.Files(), "wss-primary.slack.com": s.Socket(), "hooks.slack.com": s.Hooks()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := hosts[r.Header.Get("X-Fake-Host")]; h != nil {
			h.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
	})
	local, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Timeout: 30 * time.Second, Transport: router{local}}
}
