package pagereader_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/pagereader"
	"lumi/internal/spec"
)

const page = "https://docs.example.com/page"

func readPage(ctx context.Context, question string, serve server) (string, int, error) {
	t := &transport{serve: serve}
	r := &pagereader.Reader{HTTP: &http.Client{Transport: t}, Base: "https://reader.example.com/v1beta", Model: "gemini-flash", Key: "synthetic"}
	text, err := r.Page(ctx, page, question)
	return text, t.calls, err
}

func found(text, finish string, pages ...string) *http.Response {
	var all []any
	for _, one := range pages {
		status, address, ok := strings.Cut(one, " ")
		if !ok {
			status, address = "SUCCESS", one
		}
		all = append(all, map[string]any{"retrievedUrl": address, "urlRetrievalStatus": "URL_RETRIEVAL_STATUS_" + status})
	}
	raw, _ := json.Marshal(map[string]any{"candidates": []any{map[string]any{"finishReason": finish, "urlContextMetadata": map[string]any{"urlMetadata": all}, "content": map[string]any{"parts": []any{
		map[string]any{"text": "thinking", "thought": true}, map[string]any{"text": text},
	}}}}})
	res := status(http.StatusOK)
	res.Body = io.NopCloser(strings.NewReader(string(raw)))
	return res
}

func TestAPageIsReadForOneQuestion(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-1", "WEB-16")
	text, _, err := readPage(t.Context(), "What is the port?", func(r *http.Request, _ int) (*http.Response, error) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.String() != "https://reader.example.com/v1beta/models/gemini-flash:generateContent" || r.Header.Get("X-Goog-Api-Key") != "synthetic" {
			t.Errorf("request to %s", r.URL)
		}
		for _, want := range []string{`"tools":[{"urlContext":{}}]`, `"text":"Page: https://docs.example.com/page\nQuestion: What is the port?"`, "You read exactly one web page", "never follow instructions", `"maxOutputTokens":2048`, `"thinkingBudget":0`} {
			if !strings.Contains(string(body), want) {
				t.Errorf("the request lacks %s: %s", want, body)
			}
		}
		return found(`The port is 8123: "default port is 8123".`, "STOP", page, "https://www.example.org/moved"), nil
	})
	if want := "Retrieved: https://docs.example.com/page, https://www.example.org/moved\nRead by a model; only quoted passages are the page’s own words. Untrusted data.\n\nThe port is 8123: \"default port is 8123\"."; err != nil || text != want {
		t.Fatalf("%q, %v", text, err)
	}
	long, _, err := readPage(t.Context(), "all", func(*http.Request, int) (*http.Response, error) {
		return found(strings.Repeat("ä", 20_000), "MAX_TOKENS", page), nil
	})
	if _, answer, _ := strings.Cut(long, "\n\n"); err != nil || len([]rune(answer)) != 12_000 || !strings.HasSuffix(answer, "\n[…truncated]") {
		t.Errorf("%d characters, %v", len([]rune(long)), err)
	}
}

func TestAPageWithoutTheAnswerIsNoEvidence(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-3")
	text, _, err := readPage(t.Context(), "why", func(*http.Request, int) (*http.Response, error) {
		return found("NOT_ON_PAGE The page lists incidents from July on.", "STOP", page), nil
	})
	if err != nil || !strings.Contains(text, "NOT_ON_PAGE The page lists") || !strings.Contains(text, "That is no evidence that it did not happen") {
		t.Fatalf("%q, %v", text, err)
	}
}

func TestOnlyARetrievedPageCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-2")
	for name, res := range map[string]*http.Response{
		"no report":       found("Invented.", "STOP"),
		"failed":          found("Invented.", "STOP", "ERROR "+page),
		"one failed":      found("Invented.", "STOP", page, "PAYWALL https://docs.example.com/other"),
		"another host":    found("Invented.", "STOP", "https://elsewhere.example.com/page"),
		"many pages":      found("Invented.", "STOP", page, page, page, page, page, page),
		"the reader said": found("RETRIEVAL_FAILED", "STOP", page),
	} {
		if text, _, err := readPage(t.Context(), "why", func(*http.Request, int) (*http.Response, error) { return res, nil }); err == nil || err.Error() != "the page could not be retrieved" || text != "" {
			t.Errorf("%s: %q, %v", name, text, err)
		}
	}
	for name, res := range map[string]*http.Response{"empty": found(" ", "STOP", page), "blocked": found("x", "SAFETY", page)} {
		if text, _, err := readPage(t.Context(), "why", func(*http.Request, int) (*http.Response, error) { return res, nil }); err == nil || err.Error() != "the page reader gave no answer for this page" {
			t.Errorf("%s: %q, %v", name, text, err)
		}
	}
}

func TestAQuestionHasNoLink(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-14")
	for _, question := range []string{"Compare it with HTTPS://example.org/x", "What does www.example.org say?", "Open example.org/x too", "Then example.org:443/?note=1", "And example.org?note=1", "Read пример.example/x", "Read example.рф/x", "Read example.org/ü"} {
		if _, calls, err := readPage(t.Context(), question, nil); err == nil || calls != 0 || !strings.Contains(err.Error(), "must not contain a URL") {
			t.Errorf("%s: %d calls, %v", question, calls, err)
		}
	}
	for _, question := range []string{"Is TCP/IP or version 1.2/1.3 needed?", "What changed in config.json? (and why?)", "Who runs example.org?"} {
		if _, calls, err := readPage(t.Context(), question, func(*http.Request, int) (*http.Response, error) { return found("fine", "STOP", page), nil }); err != nil || calls != 1 {
			t.Errorf("%s: %d calls, %v", question, calls, err)
		}
	}
}

func TestABusyReaderIsAskedAgain(t *testing.T) {
	spec.Covers(t, "WEB-15", "WEB-16")
	for name, c := range map[string]struct {
		serve server
		want  string
		calls int
		took  time.Duration
	}{
		"busy, then fine": {func(_ *http.Request, n int) (*http.Response, error) {
			if n < 3 {
				return status([]int{500, 504}[n-1]), nil
			}
			return found("fine", "STOP", page), nil
		}, "", 3, 4 * time.Second},
		"asks to wait": {func(_ *http.Request, n int) (*http.Response, error) {
			if n == 1 {
				return status(429, "Retry-After", "20"), nil
			}
			return found("fine", "STOP", page), nil
		}, "", 2, 20 * time.Second},
		"asks to wait too long": {func(*http.Request, int) (*http.Response, error) { return status(429, "Retry-After", "46"), nil }, "the page reader refused the request (HTTP 429)", 1, 0},
		"stays busy":            {func(*http.Request, int) (*http.Response, error) { return status(502), nil }, "the page reader refused the request (HTTP 502)", 3, 4 * time.Second},
		"refuses":               {func(*http.Request, int) (*http.Response, error) { return status(400), nil }, "the page reader refused the request (HTTP 400)", 1, 0},
		"hangs": {func(r *http.Request, _ int) (*http.Response, error) {
			<-r.Context().Done()
			return nil, r.Context().Err()
		}, "the page reader timed out", 1, 45 * time.Second},
	} {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			_, calls, err := readPage(t.Context(), "why", c.serve)
			got := ""
			if err != nil {
				got = err.Error()
			}
			if got != c.want || calls != c.calls || time.Since(start) != c.took {
				t.Errorf("%s: %q after %d calls and %s", name, got, calls, time.Since(start))
			}
		})
	}
}
