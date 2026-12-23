package rest_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakehost"
	"lumi/internal/rest"
	"lumi/internal/spec"
)

func service(web *http.Client) *rest.Client {
	return &rest.Client{HTTP: web, Service: "Tracker", Base: "https://tracker.example.com/api/v1", Auth: http.Header{"Private-Token": {"synthetic"}}}
}

type inMemory func(r *http.Request) (int, http.Header, string)

func (f inMemory) RoundTrip(r *http.Request) (*http.Response, error) {
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	status, header, body := f(r)
	if status == 0 {
		<-r.Context().Done()
		return nil, r.Context().Err()
	}
	return &http.Response{StatusCode: status, Header: header, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
}

func TestTheCredentialStaysInTheAPI(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-1")
	var seen []string
	web := fakehost.New(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Host+r.URL.Path+" "+r.Header.Get("Private-Token"))
		if to, ok := strings.CutPrefix(r.URL.Path, "/api/v1/to/"); ok {
			target, _ := url.QueryUnescape(to)
			w.Header().Set("Location", target)
			w.WriteHeader(http.StatusFound)
			return
		}
		io.WriteString(w, `{"ok":true}`)
	}))
	to := func(target string) string { return "/to/" + url.QueryEscape(url.QueryEscape(target)) }
	var answer struct{ OK bool }
	if err := service(web).Get(t.Context(), to("/api/v1/moved"), nil, &answer); err != nil || !answer.OK {
		t.Errorf("a redirect inside the API was not followed: %v", err)
	}
	if want := "tracker.example.com/api/v1/moved synthetic"; len(seen) != 2 || seen[1] != want {
		t.Errorf("the service saw %q", seen)
	}
	if err := service(web).Get(t.Context(), to("https://Tracker.Example.com/api/v1/moved"), nil, &answer); err != nil {
		t.Errorf("a redirect to the same host in other letters was not followed: %v", err)
	}
	for _, target := range []string{"https://evil.example.com/api/v1/x", "/other", "/api/v1/../v2/x", "http://tracker.example.com/api/v1/x", "https://tracker.example.com:444/api/v1/x"} {
		seen = nil
		err := service(web).Get(t.Context(), to(target), nil, &answer)
		if rest.Status(err) != http.StatusFound || len(seen) != 1 {
			t.Errorf("a redirect to %s: %v, seen %q", target, err, seen)
		}
	}
	seen = nil
	if _, err := service(web).Do(t.Context(), rest.Request{Method: http.MethodPost, Path: to("/api/v1/moved"), Body: struct{}{}}, nil); rest.Status(err) != http.StatusFound || len(seen) != 1 {
		t.Errorf("a write followed a redirect: %v, seen %q", err, seen)
	}
	seen = nil
	plain := service(web)
	plain.Base = "http://tracker.example.com/api/v1"
	if err := plain.Get(t.Context(), "/x", nil, nil); err == nil || len(seen) > 0 {
		t.Errorf("without TLS: %v, seen %q", err, seen)
	}
}

func TestANameInAPathStaysOneName(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-2")
	var seen []string
	web := fakehost.New(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { seen = append(seen, r.RequestURI) }))
	for name, want := range map[string]string{
		"group/project": "/api/v1/projects/group%2Fproject/issues",
		"a?b#c%2F":      "/api/v1/projects/a%3Fb%23c%252F/issues",
		"..":            "",
		"../../v2":      "",
		"x/../../y":     "",
		"":              "",
	} {
		seen = nil
		err := service(web).Get(t.Context(), rest.Path("/projects/%s/issues", name), nil, nil)
		if want == "" && (err == nil || len(seen) > 0) || want != "" && (err != nil || !slices.Equal(seen, []string{want})) {
			t.Errorf("%q: %v, seen %q", name, err, seen)
		}
	}
}

func TestALimitedRequestIsMadeAgain(t *testing.T) {
	spec.Covers(t, "SVC-3", "SVC-5")
	for name, c := range map[string]struct {
		header   string
		refusals int
		calls    int
		took     time.Duration
		says     string
	}{
		"as the service says": {"7", 1, 2, 7 * time.Second, ""},
		"without a time":      {"", 2, 3, 4 * time.Second, ""},
		"again and again":     {"1", 9, 3, 2 * time.Second, "Tracker limits how often it may be asked (429). Try again in 1s. It says: slow down"},
		"for too long":        {"16", 1, 1, 0, "Tracker limits how often it may be asked (429). Try again in 16s. It says: slow down"},
		"for ever":            {"99999999999999", 1, 1, 0, "Tracker limits how often it may be asked (429). Try again in 24h0m0s. It says: slow down"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				calls, start := 0, time.Now()
				web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) {
					calls++
					if calls > c.refusals {
						return 200, nil, `{}`
					}
					header := http.Header{}
					if c.header != "" {
						header.Set("Retry-After", c.header)
					}
					return 429, header, `{"message":"slow down"}`
				})}
				err := service(web).Get(t.Context(), "/x", nil, nil)
				if text := said(err); text != c.says || calls != c.calls || time.Since(start) != c.took {
					t.Errorf("%d calls in %s, error %q", calls, time.Since(start), text)
				}
			})
		})
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) {
			return 429, http.Header{"Retry-After": {"9"}}, ""
		})}
		start := time.Now()
		if err := service(web).Get(ctx, "/x", nil, nil); rest.Status(err) != 429 || time.Since(start) > 0 || ctx.Err() != nil {
			t.Errorf("a call that has less time left: %v", err)
		}
	})
}

func said(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestAnErrorSaysWhatHappened(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-4")
	for _, c := range []struct {
		status int
		body   string
		want   string
	}{
		{400, `{"errorMessages":["The value 'X' does not exist."],"errors":{}}`, "Tracker refused the request (400). It says: The value 'X' does not exist."},
		{422, `{"message":{"title":["is missing","is short"],"base":"no"}}`, "Tracker refused the request (422). It says: base: no title: is missing is short"},
		{401, `{"message":"Unauthorized; scope does not match"}`, "Tracker does not accept the credential of this connection (401). It says: Unauthorized; scope does not match"},
		{400, `{"success":false,"errors":[{"code":7003,"message":"Could not route to /x"}]}`, "Tracker refused the request (400). It says: Could not route to /x"},
		{403, `{"error":"insufficient_scope","error_description":"The request requires more","scope":"read"}`, "Tracker does not allow this to the account of this connection (403). It says: insufficient_scope: The request requires more"},
		{403, `<html>secret page</html>`, "Tracker does not allow this to the account of this connection (403)."},
		{404, ``, "Tracker has no such thing, or does not show it to the account of this connection (404)."},
		{503, `{"error":"` + strings.Repeat("long ", 100) + `"}`, "Tracker has a problem of its own; try again later (503). It says: " + strings.TrimSpace(strings.Repeat("long ", 100))[:299] + "…"},
	} {
		web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) { return c.status, nil, c.body })}
		err := service(web).Get(t.Context(), "/x", nil, nil)
		if said(err) != c.want || rest.Status(err) != c.status {
			t.Errorf("%d reads %q", c.status, said(err))
		}
	}
	down := &http.Client{Transport: broken{}}
	if err := service(down).Get(t.Context(), "/x", url.Values{"q": {"private"}}, nil); said(err) != "Tracker could not be reached: no such host" {
		t.Errorf("a lost connection reads %q", said(err))
	}
	web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) { return 200, nil, "<html>" })}
	if err := service(web).Get(t.Context(), "/x", nil, new(map[string]any)); !strings.HasPrefix(said(err), "Tracker gave an answer that cannot be read: ") {
		t.Errorf("an unreadable answer reads %q", said(err))
	}
}

type broken struct{}

func (broken) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("no such host")
}

func TestARequestIsBounded(t *testing.T) {
	spec.Covers(t, "SVC-6")
	web := &http.Client{Transport: inMemory(func(r *http.Request) (int, http.Header, string) {
		return 200, nil, `"` + strings.Repeat("x", 1_999_999) + `"`
	})}
	var text string
	if err := service(web).Get(t.Context(), "/x", nil, &text); said(err) != "the answer of Tracker is larger than 2 MB; ask for less" || text != "" {
		t.Errorf("a large answer: %v, %d bytes", err, len(text))
	}
	var raw []byte
	if _, err := service(web).Do(t.Context(), rest.Request{Path: "/x", Most: 3_000_000}, &raw); err != nil || len(raw) != 2_000_001 || !json.Valid(raw) {
		t.Errorf("with a higher limit: %v, %d bytes", err, len(raw))
	}
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) { return 0, nil, "" })}
		if err := service(web).Get(t.Context(), "/x", nil, nil); said(err) != "Tracker did not answer within 30s" || time.Since(start) != 30*time.Second {
			t.Errorf("a silent service: %v after %s", err, time.Since(start))
		}
	})
}

func TestAnAnswerIsReadAsAStream(t *testing.T) {
	spec.Covers(t, "SVC-8")
	refusals := 1
	web := &http.Client{Transport: inMemory(func(r *http.Request) (int, http.Header, string) {
		if refusals--; refusals >= 0 {
			return 429, http.Header{"Retry-After": {"0"}}, ""
		}
		if r.URL.Path == "/api/v1/none" {
			return 404, nil, `{"message":"no such log"}`
		}
		return 200, http.Header{"Content-Type": {"text/plain"}}, strings.Repeat("line\n", 1_000_000)
	})}
	res, err := service(web).Open(t.Context(), rest.Request{Path: "/log"})
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if n, err := io.Copy(io.Discard, res.Body); n != 5_000_000 || err != nil || res.Header.Get("Content-Type") != "text/plain" {
		t.Errorf("read %d bytes of %v: %v", n, res.Header, err)
	}
	if _, err := service(web).Open(t.Context(), rest.Request{Path: "/none"}); rest.Status(err) != 404 || !strings.HasSuffix(said(err), "It says: no such log") {
		t.Errorf("a refusal reads %q", said(err))
	}
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		web := &http.Client{Transport: stalling{}}
		res, err := service(web).Open(t.Context(), rest.Request{Path: "/log"})
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if got, err := io.ReadAll(res.Body); string(got) != "begun" || said(err) != "Tracker did not answer within 30s" || time.Since(start) != 30*time.Second {
			t.Errorf("a stream that stalls: %q, %v after %s", got, err, time.Since(start))
		}
	})
}

type stalling struct{}

func (stalling) RoundTrip(r *http.Request) (*http.Response, error) {
	ended := readerFunc(func([]byte) (int, error) {
		<-r.Context().Done()
		return 0, r.Context().Err()
	})
	return &http.Response{StatusCode: 200, Body: io.NopCloser(io.MultiReader(strings.NewReader("begun"), ended)), Request: r}, nil
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func TestABodyIsSentAsJSON(t *testing.T) {
	t.Parallel()
	var got, kind string
	web := &http.Client{Transport: inMemory(func(r *http.Request) (int, http.Header, string) {
		raw, _ := io.ReadAll(r.Body)
		got, kind = r.Method+" "+string(raw), r.Header.Get("Content-Type")
		return 201, http.Header{"X-Next-Page": {"2"}}, `{"id":7}`
	})}
	var made struct{ ID int }
	header, err := service(web).Do(t.Context(), rest.Request{Method: http.MethodPost, Path: "/x", Body: map[string]string{"title": "a"}}, &made)
	if err != nil || made.ID != 7 || header.Get("X-Next-Page") != "2" || got != `POST {"title":"a"}` || kind != "application/json" {
		t.Errorf("%v: sent %s as %q, got %d and %v", err, got, kind, made.ID, header)
	}
}

func TestAnAnswerWithoutContentIsAnError(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-7")
	web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) { return 200, nil, " null\n" })}
	if err := service(web).Get(t.Context(), "/x", nil, new([]string)); said(err) != "Tracker gave an answer without content, so nothing is known" {
		t.Errorf("null reads %q", said(err))
	}
	for _, status := range []int{202, 204} {
		web := &http.Client{Transport: inMemory(func(*http.Request) (int, http.Header, string) { return status, nil, "[]" })}
		err := service(web).Get(t.Context(), "/x", nil, new([]string))
		if _, unclear := errors.AsType[*rest.Unclear](err); !unclear {
			t.Errorf("a read answered with status %d: %v", status, err)
		}
	}
	short := fakehost.New(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "5000")
		io.WriteString(w, `[]`)
	}))
	if err := service(short).Get(t.Context(), "/x", nil, new([]string)); said(err) != "Tracker closed the connection before its answer was complete: unexpected EOF" {
		t.Errorf("an answer that breaks off reads %q", said(err))
	}
}
