package write_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"lumi/internal/slackapi/write"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

type answers func(*http.Request) (*http.Response, error)

func (a answers) RoundTrip(r *http.Request) (*http.Response, error) { return a(r) }

func TestAStopDoesNotCutOffAPrivateNote(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-49")
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	slack := answers(func(r *http.Request) (*http.Response, error) {
		stop()
		if err := r.Context().Err(); err != nil {
			return nil, err
		}
		return &http.Response{StatusCode: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"60"}}, Body: http.NoBody, Request: r}, nil
	})
	w := write.New(&slacktransport.Transport{HTTP: &http.Client{Transport: slack}, Base: slacktransport.DefaultBase}, strings.Repeat("x", 8))
	err := w.Private(ctx, slacktransport.Params{"text": "a note"})
	if err == nil || slacktransport.Unknown(err) {
		t.Fatalf("a note that Slack put off during a stop ended with %v", err)
	}
}
