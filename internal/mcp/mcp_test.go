package mcp_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	t.Parallel()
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

func TestAServerAsksInTheMiddleOfAStream(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-9")
	fake := fakemcp.New(token)
	fake.Stream = true
	server := client(fakehost.New(t, fake))
	ctx, cancel := context.WithTimeout(t.Context(), patience.For(5*time.Second))
	defer cancel()
	if _, err := server.Call(ctx, "a", nil); err != nil {
		t.Fatal(err)
	}
	fake.Asks = true
	if result, err := server.Call(ctx, "a", nil); err != nil || result.Text != "a answered" {
		t.Errorf("got %+v, %v", result, err)
	}
	replies := fake.Replies()
	slices.Sort(replies)
	if want := []string{`{"error":{"code":-32601,"message":"Method not found"},"id":"2","jsonrpc":"2.0"}`, `{"id":"1","jsonrpc":"2.0","result":{}}`}; !slices.Equal(replies, want) {
		t.Errorf("the server reads %q", replies)
	}
}

type endless struct{ context.Context }

func (e endless) Read(p []byte) (int, error) {
	select {
	case <-e.Done():
		return 0, e.Err()
	case <-time.After(time.Second):
		return copy(p, ": still here\n\n"), nil
	}
}

func (e endless) RoundTrip(r *http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(endless{r.Context()})}, nil
}

func TestAStreamWithoutEndIsLeft(t *testing.T) {
	spec.Covers(t, "DDG-21")
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		start := time.Now()
		if _, err := client(&http.Client{Transport: endless{}}).Call(ctx, "a", nil); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != time.Minute {
			t.Errorf("got %v after %s", err, time.Since(start))
		}
	})
}

func TestAnEndedSessionIsOpenedAgain(t *testing.T) {
	t.Parallel()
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

func TestACallThatMustNotBeSentTwice(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-29")
	fake := fakemcp.New(token)
	server := client(fakehost.New(t, fake))
	if _, err := server.Call(t.Context(), "a", nil); err != nil {
		t.Fatal(err)
	}
	fake.EndSessions()
	if result, err := server.CallOnce(t.Context(), "b", nil); err != nil || result.Text != "b answered" || fake.Opened() != 2 {
		t.Fatalf("got %+v, %v with %d sessions", result, err, fake.Opened())
	}
	fake.Answer = func(fakemcp.Call) fakemcp.Answer {
		return fakemcp.Answer{Status: http.StatusBadRequest, Message: "broken"}
	}
	before := len(fake.Calls())
	_, err := server.CallOnce(t.Context(), "b", nil)
	if n := len(fake.Calls()) - before; err == nil || mcp.Unsent(err) || n != 1 {
		t.Errorf("%d calls, %v", n, err)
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
	t.Parallel()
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
	t.Parallel()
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

func TestAnAnswerWithoutAResultIsNoEmptyResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-20")
	fake := fakemcp.New(token)
	server := client(fakehost.New(t, fake))
	for _, odd := range []any{map[string]any{}, map[string]any{"content": nil}, map[string]any{"resultType": "input_required", "inputRequests": map[string]any{}}} {
		fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Answer{Result: odd} }
		_, err := server.Call(t.Context(), "a", nil)
		says(t, err, "Datadog gave an answer that cannot be read: it has no content")
	}
	fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Answer{Result: map[string]any{"content": []any{}}} }
	if result, err := server.Call(t.Context(), "a", nil); err != nil || result.Text != "" {
		t.Errorf("an empty result: %+v, %v", result, err)
	}
}

func TestAListOfToolsIsBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-16")
	fake := fakemcp.New(token)
	fake.Page = 2000
	server := client(fakehost.New(t, fake))
	many := make([]fakemcp.Tool, 1001)
	for i := range many {
		many[i] = fakemcp.Tool{Name: fmt.Sprintf("get_%d", i), InputSchema: object}
	}
	fake.SetTools(many[:1000]...)
	if tools, err := server.Tools(t.Context()); err != nil || len(tools) != 1000 {
		t.Fatalf("%d tools, %v", len(tools), err)
	}
	for name, c := range map[string]struct {
		tools []fakemcp.Tool
		page  int
	}{
		"too many":  {many, 2000},
		"too large": {[]fakemcp.Tool{{Name: "a", Description: strings.Repeat("x", 3_000_000), InputSchema: object}, {Name: "b", Description: strings.Repeat("x", 3_000_000), InputSchema: object}, {Name: "c", InputSchema: object}}, 1},
		"too slow":  {many[:21], 1},
	} {
		fake.SetTools(c.tools...)
		fake.Page = c.page
		before := len(fake.Seen())
		_, err := server.Tools(t.Context())
		says(t, err, "Datadog lists more than 1000 tools, 20 pages or 4 MB of them")
		if n, most := len(fake.Seen())-before, map[string]int{"too many": 1, "too large": 2, "too slow": 20}[name]; n != most {
			t.Errorf("%s: %d requests", name, n)
		}
	}
}

func TestOnlyKnownVersionsAreSpoken(t *testing.T) {
	t.Parallel()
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
	const unknown = "Datadog speaks a version of MCP the bot does not know: "
	for _, c := range []struct {
		refusal fakemcp.Answer
		want    string
	}{
		{fakemcp.Answer{Status: 400, Code: -32022, Message: "Unsupported protocol version", Data: map[string]any{"supported": []string{"2026-07-28", "2027-01-01"}, "requested": "2025-06-18"}}, unknown + `"2026-07-28, 2027-01-01"`},
		{fakemcp.Answer{Status: 400, Code: -32020, Message: "Header mismatch: Mcp-Method is missing. This server speaks 2026-07-28."}, unknown + `"Header mismatch: Mcp-Method is missing. This server speaks 2026-07-28."`},
		{fakemcp.Answer{Status: 404, Code: -32601, Message: "Method not found"}, unknown + `"Method not found"`},
		{fakemcp.Answer{Status: 200, Code: -32602, Message: "Unsupported protocol version", Data: map[string]any{"supported": []string{"2024-10-07"}}}, unknown + `"2024-10-07"`},
	} {
		fake := fakemcp.New(token)
		server := client(fakehost.New(t, fake))
		fake.Refuse(c.refusal)
		_, err := server.Call(t.Context(), "a", nil)
		says(t, err, c.want+"; the bot speaks 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05")
		if len(fake.Seen()) != 1 {
			t.Errorf("%+v: %q", c.refusal, fake.Seen())
		}
	}
	fake := fakemcp.New(token)
	server := client(fakehost.New(t, fake))
	for _, c := range []struct {
		refusal fakemcp.Answer
		want    string
	}{
		{fakemcp.Answer{Code: -32602, Message: "no such operator", Data: map[string]any{"supported": []string{"and", "or"}}}, "Datadog refused the call: no such operator"},
		{fakemcp.Answer{Status: 400, Code: -32022, Message: "Unsupported protocol version", Data: map[string]any{"supported": []string{"2026-07-28"}}}, unknown + `"2026-07-28"; the bot speaks 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05`},
	} {
		fake.Answer = func(fakemcp.Call) fakemcp.Answer { return c.refusal }
		_, err := server.Call(t.Context(), "a", nil)
		says(t, err, c.want)
	}
	fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Text("ok") }
	if _, err := server.Call(t.Context(), "a", nil); err != nil || fake.Opened() != 2 {
		t.Errorf("after the server changed its version: %v, %d sessions", err, fake.Opened())
	}
}
