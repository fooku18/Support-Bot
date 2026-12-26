package mcp_test

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakemcp"
	"lumi/internal/crash"
	"lumi/internal/mcp"
	"lumi/internal/redact"
	"lumi/internal/spec"
)

type tokens struct {
	t      *testing.T
	asked  []time.Duration
	start  time.Time
	life   int
	refuse func(w http.ResponseWriter, n int) bool
}

func (s *tokens) RoundTrip(r *http.Request) (*http.Response, error) {
	return inMemory{http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.asked = append(s.asked, time.Since(s.start))
		id, secret, _ := r.BasicAuth()
		body, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.URL.String() != "https://mcp.example.com/oauth/token" || id != "lumi%3Aread" || secret != "a+synthetic%2Fsecret!*'()" || string(body) != "grant_type=client_credentials" {
			s.t.Errorf("%s %s by %s:%s with %s", r.Method, r.URL, id, secret, body)
		}
		if s.refuse != nil && s.refuse(w, len(s.asked)) {
			return
		}
		fmt.Fprintf(w, `{"access_token":%q,"token_type":"bearer","expires_in":%d}`, s.token(len(s.asked)), s.life)
	})}.RoundTrip(r)
}

func (s *tokens) token(n int) string { return fmt.Sprintf("synthetic-access-token-%d", n) }

func signingIn(t *testing.T, life int) (*tokens, *mcp.Credentials) {
	s := &tokens{t: t, life: life, start: time.Now()}
	return s, &mcp.Credentials{HTTP: &http.Client{Transport: s}, URL: "https://mcp.example.com/oauth/token", ID: "lumi:read", Secret: "a synthetic/secret!*'()"}
}

func (s *tokens) want(c *mcp.Credentials, value string, asked int) {
	s.t.Helper()
	got, err := c.Token(s.t.Context())
	synctest.Wait()
	if err != nil || got != value || len(s.asked) != asked {
		s.t.Errorf("after %s: %q, %v, asked at %v", time.Since(s.start), got, err, s.asked)
	}
}

func TestATokenIsRenewedBeforeItEnds(t *testing.T) {
	spec.Covers(t, "MCP-6", "MCP-7", "MCP-11")
	synctest.Test(t, func(t *testing.T) {
		s, c := signingIn(t, 600)
		s.want(c, s.token(1), 1)
		if got := redact.Secrets("a " + s.token(1) + " b"); got != "a [redacted] b" {
			t.Error(got)
		}
		time.Sleep(299 * time.Second)
		s.want(c, s.token(1), 1)
		time.Sleep(2 * time.Second)
		s.want(c, s.token(1), 2)
		s.want(c, s.token(2), 2)
		s.refuse = func(w http.ResponseWriter, _ int) bool { w.WriteHeader(500); return true }
		time.Sleep(560 * time.Second)
		s.want(c, s.token(2), 3)
		time.Sleep(5 * time.Second)
		s.want(c, s.token(2), 3)
		s.refuse = nil
		time.Sleep(15 * time.Second)
		s.want(c, s.token(4), 4)
		if got := redact.Secrets(s.token(1) + " " + s.token(2) + " " + s.token(4)); got != s.token(1)+" [redacted] [redacted]" {
			t.Error(got)
		}
	})
}

func TestARequestWaitsForTheNextTokenShortlyBeforeTheEnd(t *testing.T) {
	spec.Covers(t, "MCP-7")
	synctest.Test(t, func(t *testing.T) {
		s, c := signingIn(t, 100)
		s.want(c, s.token(1), 1)
		time.Sleep(91 * time.Second)
		s.want(c, s.token(2), 2)
	})
}

func TestATokenIsNotAskedForTooOften(t *testing.T) {
	spec.Covers(t, "MCP-9", "MCP-10")
	synctest.Test(t, func(t *testing.T) {
		s, c := signingIn(t, 600)
		wait := ""
		s.refuse = func(w http.ResponseWriter, _ int) bool {
			w.Header().Set("Retry-After", wait)
			w.WriteHeader(http.StatusTooManyRequests)
			return true
		}
		no := func(asked int) {
			t.Helper()
			if _, err := c.Token(t.Context()); !errors.Is(err, mcp.ErrNoToken) || !strings.Contains(err.Error(), "HTTP 429") || len(s.asked) != asked {
				t.Errorf("after %s: %v, asked at %v", time.Since(s.start), err, s.asked)
			}
		}
		no(1)
		time.Sleep(14 * time.Second)
		no(1)
		time.Sleep(time.Second)
		wait = "120"
		no(2)
		time.Sleep(119 * time.Second)
		no(2)
		time.Sleep(time.Second)
		wait = "86400"
		no(3)
		time.Sleep(59 * time.Minute)
		no(3)
		time.Sleep(time.Minute)
		no(4)
	})
}

func TestWhatIsNoTokenHasItsReason(t *testing.T) {
	spec.Covers(t, "MCP-10")
	answer := func(status int, body string) func(http.ResponseWriter, int) bool {
		return func(w http.ResponseWriter, _ int) bool { w.WriteHeader(status); io.WriteString(w, body); return true }
	}
	for want, c := range map[string]struct {
		refuse func(http.ResponseWriter, int) bool
		kind   error
	}{
		"does not accept the client ID": {answer(401, `{"error":"SECRET"}`), mcp.ErrSignIn},
		"HTTP 302":                      {answer(302, ""), mcp.ErrNoToken},
		"cannot be read":                {answer(200, "<html>"), mcp.ErrNoToken},
		"larger than 16 KB":             {answer(200, strings.Repeat(" ", 17<<10)), mcp.ErrNoToken},
		"token_type":                    {answer(200, `{"access_token":"synthetic-access-token","token_type":"mac","expires_in":60}`), mcp.ErrNoToken},
		"shorter than 16":               {answer(200, `{"access_token":"short","token_type":"Bearer","expires_in":60}`), mcp.ErrNoToken},
		"expires_in is missing":         {answer(200, `{"access_token":"synthetic-access-token","token_type":"Bearer"}`), mcp.ErrNoToken},
		"within 10s":                    {func(http.ResponseWriter, int) bool { time.Sleep(11 * time.Second); return true }, mcp.ErrNoToken},
	} {
		synctest.Test(t, func(t *testing.T) {
			s, source := signingIn(t, 600)
			s.refuse = c.refuse
			_, err := source.Token(t.Context())
			if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "SECRET") || !errors.Is(err, c.kind) {
				t.Errorf("want %s, got %v", want, err)
			}
			time.Sleep(time.Minute)
		})
	}
}

func TestACrashWhileSigningInIsAnError(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-9")
	s, c := signingIn(t, 600)
	s.refuse = func(http.ResponseWriter, int) bool { panic("a bug") }
	if _, err := c.Token(t.Context()); crash.Of(err) == nil {
		t.Errorf("got the error %v, want the crash", err)
	}
}

func TestARefusedTokenIsReplaced(t *testing.T) {
	spec.Covers(t, "MCP-8")
	synctest.Test(t, func(t *testing.T) {
		s, source := signingIn(t, 3600)
		fake := fakemcp.New(s.token(1), fakemcp.Tool{Name: "a", InputSchema: object})
		server := client(&http.Client{Transport: inMemory{fake}})
		server.Token, server.Refused = source.Token, source.Refused
		if _, err := server.Tools(t.Context()); err != nil {
			t.Fatal(err)
		}
		fake.SetToken(s.token(2))
		time.Sleep(20 * time.Second)
		if _, err := server.Call(t.Context(), "a", nil); err == nil || len(fake.Calls()) != 0 || len(s.asked) != 1 {
			t.Errorf("a call with a refused token: %v, %d calls, asked at %v", err, len(fake.Calls()), s.asked)
		}
		if _, err := server.Call(t.Context(), "a", nil); err != nil || len(s.asked) != 2 {
			t.Errorf("the next call: %v, asked at %v", err, s.asked)
		}
		fake.SetToken(s.token(3))
		time.Sleep(20 * time.Second)
		if tools, err := server.Tools(t.Context()); err != nil || len(tools) != 1 || len(s.asked) != 3 {
			t.Errorf("the list with a refused token: %v, asked at %v", err, s.asked)
		}
		fake.SetToken("another")
		_, err := server.Tools(t.Context())
		if !errors.Is(err, mcp.ErrSignIn) || len(s.asked) != 3 {
			t.Errorf("no new token so soon: %v, asked at %v", err, s.asked)
		}
	})
}
