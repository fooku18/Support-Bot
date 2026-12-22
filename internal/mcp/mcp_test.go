package mcp_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemcp"
	"lumi/e2e/patience"
	"lumi/internal/mcp"
	"lumi/internal/spec"
)

const token = "synthetic-token"

var object = json.RawMessage(`{"type":"object"}`)

func client(web *http.Client) *mcp.Server {
	return &mcp.Server{HTTP: web, Name: "Datadog", URL: "https://mcp.example.com/v1/mcp?toolsets=all", Token: func(context.Context) (string, error) { return token, nil }}
}

type inMemory struct{ http.Handler }

func (m inMemory) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	m.ServeHTTP(w, r)
	return w.Result(), nil
}

func says(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil || err.Error() != want {
		t.Errorf("got the error %v, want %s", err, want)
	}
}

func TestToolsAndAnswersInBothForms(t *testing.T) {
	spec.Covers(t, "DDG-9")
	for name, stream := range map[string]bool{"plain": false, "streamed": true} {
		t.Run(name, func(t *testing.T) {
			fake := fakemcp.New(token, fakemcp.Tool{Name: "a", InputSchema: object}, fakemcp.Tool{Name: "b", InputSchema: object}, fakemcp.Tool{Name: "c", InputSchema: object, Annotations: map[string]any{"readOnlyHint": true}})
			fake.Stream = stream
			fake.Answer = func(fakemcp.Call) fakemcp.Answer {
				answer := fakemcp.Text("first, line\nsecond", "third")
				answer.Content = append(answer.Content, map[string]any{"type": "image", "data": "aGk=", "mimeType": "image/png"})
				return answer
			}
			server := client(fakehost.New(t, fake))
			ctx, cancel := context.WithTimeout(t.Context(), patience.For(5*time.Second))
			defer cancel()
			tools, err := server.Tools(ctx)
			if err != nil || len(tools) != 3 || tools[2].Name != "c" || tools[0].Annotations.ReadOnlyHint != nil || !*tools[2].Annotations.ReadOnlyHint {
				t.Fatalf("got %+v, %v", tools, err)
			}
			result, err := server.Call(ctx, "a", json.RawMessage(`{"query":"x"}`))
			if want := "first, line\nsecond\nthird\n[non-text content omitted: image]"; err != nil || result.Text != want || result.Error {
				t.Errorf("got %+v, %v", result, err)
			}
			if calls := fake.Calls(); len(calls) != 1 || calls[0].Tool != "a" || calls[0].Arguments["query"] != "x" {
				t.Errorf("the server saw %+v", calls)
			}
			fake.Answer = func(fakemcp.Call) fakemcp.Answer {
				return fakemcp.Answer{Result: map[string]any{"structuredContent": map[string]any{"count": 0}, "isError": true}}
			}
			result, err = server.Call(ctx, "a", json.RawMessage("null"))
			if calls := fake.Calls(); err != nil || result.Text != `{"count":0}` || !result.Error || calls[1].Arguments == nil {
				t.Errorf("structured content alone: %+v, %v, %+v", result, err, calls)
			}
			if fake.Opened() != 1 {
				t.Errorf("%d sessions for one server", fake.Opened())
			}
		})
	}
}

func TestAnEndedSessionIsOpenedAgain(t *testing.T) {
	spec.Covers(t, "DDG-14")
	fake := fakemcp.New(token)
	server := client(fakehost.New(t, fake))
	for range 2 {
		if result, err := server.Call(t.Context(), "a", nil); err != nil || result.Text != "a answered" {
			t.Fatalf("got %+v, %v", result, err)
		}
		fake.EndSessions()
	}
	if fake.Opened() != 2 || len(fake.Calls()) != 2 {
		t.Errorf("%d sessions, %d calls", fake.Opened(), len(fake.Calls()))
	}
	fake.Refuse(fakemcp.Answer{Status: http.StatusNotFound, Message: "gone"})
	before := len(fake.Seen())
	_, err := server.Call(t.Context(), "a", nil)
	says(t, err, "Datadog has no such thing, or does not show it to the account of this connection (404). It says: gone")
	if n := len(fake.Seen()) - before; n > 3 {
		t.Errorf("%d requests to a server that is gone", n)
	}
}

func TestAServerThatIsAskedTooOften(t *testing.T) {
	spec.Covers(t, "DDG-15")
	synctest.Test(t, func(t *testing.T) {
		fake := fakemcp.New(token)
		server := client(&http.Client{Transport: inMemory{fake}})
		fake.Refuse(fakemcp.Answer{Status: http.StatusTooManyRequests, Wait: "10", Message: "burst limit"})
		time.AfterFunc(9*time.Second, func() { fake.Refuse(fakemcp.Answer{}) })
		start := time.Now()
		if result, err := server.Call(t.Context(), "a", nil); err != nil || result.Text != "a answered" || time.Since(start) != 10*time.Second {
			t.Errorf("got %+v, %v after %s", result, err, time.Since(start))
		}
		fake.Refuse(fakemcp.Answer{Status: http.StatusTooManyRequests, Wait: "10", Message: "burst limit"})
		seen, start := len(fake.Seen()), time.Now()
		_, err := server.Call(t.Context(), "a", nil)
		says(t, err, "Datadog limits how often it may be asked (429). Try again in 10s. It says: burst limit")
		if n := len(fake.Seen()) - seen; n != 3 || time.Since(start) != 20*time.Second {
			t.Errorf("%d requests in %s", n, time.Since(start))
		}
		fake.Refuse(fakemcp.Answer{Status: http.StatusTooManyRequests, Wait: "16"})
		start = time.Now()
		if _, err := server.Call(t.Context(), "a", nil); err == nil || time.Since(start) != 0 {
			t.Errorf("a long wait: %v after %s", err, time.Since(start))
		}
	})
}

func TestTheTokenStaysAtTheServer(t *testing.T) {
	spec.Covers(t, "DDG-2")
	var seen []string
	web := fakehost.New(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Host+r.RequestURI+" "+r.Header.Get("Authorization"))
		if len(seen) > 1 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Location", "https://mcp.example.com/other")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	_, err := client(web).Tools(t.Context())
	says(t, err, "Datadog answered with a redirect that leaves its API, which the bot does not follow (307).")
	if want := []string{"mcp.example.com/v1/mcp?toolsets=all Bearer " + token}; !slices.Equal(seen, want) {
		t.Errorf("seen %q", seen)
	}
	plain := client(web)
	plain.URL, seen = "http://mcp.example.com/v1/mcp", nil
	_, err = plain.Tools(t.Context())
	says(t, err, "the address of Datadog must begin with https://")
	if len(seen) > 0 {
		t.Errorf("without TLS it saw %q", seen)
	}
}

func TestWhatCannotBeReadIsAnError(t *testing.T) {
	spec.Covers(t, "DDG-16")
	fake := fakemcp.New(token)
	server := client(fakehost.New(t, fake))
	text := strings.Repeat("x", 4_000_000)
	fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Text(text) }
	for _, stream := range []bool{false, true} {
		fake.Stream = stream
		_, err := server.Call(t.Context(), "a", nil)
		says(t, err, "the answer of Datadog is larger than 4 MB; ask for less")
	}
	fake.Stream = false
	text = strings.Repeat("x", 3_900_000)
	if result, err := server.Call(t.Context(), "a", nil); err != nil || len(result.Text) != len(text) {
		t.Errorf("%d bytes, %v", len(result.Text), err)
	}
	for kind, body := range map[string]string{"text/html": "<html>", "application/json": `{"jsonrpc":"2.0","id":1}`, "text/event-stream": "data: {\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{}}\n\n"} {
		odd := client(fakehost.New(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", kind)
			w.Write([]byte(body))
		})))
		if _, err := odd.Tools(t.Context()); err == nil || !strings.HasPrefix(err.Error(), "Datadog gave an answer that cannot be read: it ") {
			t.Errorf("%s: %v", kind, err)
		}
	}
}

func TestOnlyKnownVersionsAreSpoken(t *testing.T) {
	spec.Covers(t, "DDG-19")
	for version, want := range map[string]string{
		"2025-11-25": "",
		"2024-11-05": "",
		"2026-07-28": `Datadog speaks a version of MCP the bot does not know: "2026-07-28"; the bot speaks 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05`,
	} {
		fake := fakemcp.New(token)
		fake.Version = version
		_, err := client(fakehost.New(t, fake)).Call(t.Context(), "a", nil)
		if want != "" {
			says(t, err, want)
		} else if err != nil {
			t.Errorf("%s: %v", version, err)
		}
		if made := len(fake.Calls()); made != 1 && want == "" || made > 0 && want != "" {
			t.Errorf("%s: %d calls", version, made)
		}
	}
}
