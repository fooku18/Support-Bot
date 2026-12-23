package slackapi_test

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

type directory struct {
	mu     sync.Mutex
	asked  []string
	answer func(r *http.Request, id string) (int, string)
}

func (d *directory) RoundTrip(r *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(r.Body)
	_, id, _ := strings.Cut(string(body), "user=")
	d.mu.Lock()
	d.asked = append(d.asked, id)
	d.mu.Unlock()
	status, text := d.answer(r, id)
	if r.Context().Err() != nil {
		return nil, r.Context().Err()
	}
	return &http.Response{StatusCode: status, Header: http.Header{"Retry-After": {"30"}}, Body: io.NopCloser(strings.NewReader(text))}, nil
}

func profile(display, real string) string {
	raw, _ := json.Marshal(map[string]any{"ok": true, "user": map[string]any{"profile": map[string]string{"display_name": display, "real_name": real}}})
	return string(raw)
}

func names(t *testing.T, d *directory, p *slackapi.People, ids ...string) map[string]string {
	t.Helper()
	c := slackapi.New(&slacktransport.Transport{HTTP: &http.Client{Transport: d}, Base: "https://slack.example.com/api/"}, "synthetic")
	var views []slackapi.View
	for _, id := range ids {
		views = append(views, slackapi.View{UserID: &id})
	}
	return p.Names(t.Context(), c, "T0123456789", views)
}

func people(count, from int) []string {
	var out []string
	for i := range count {
		out = append(out, fmt.Sprintf("U%d", from+i))
	}
	return out
}

func TestNamesComeFromTheProfile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-7", "CTX-14")
	answers := map[string]string{
		"U1": profile("Alex\x01 Example\n", "x"),
		"U2": profile(" ", "Robin Example"),
		"U3": `{"ok":true,"user":{"real_name":"Kim Example"}}`,
		"U4": profile("", ""),
		"U5": profile(strings.Repeat("ä", 100), ""),
	}
	d := &directory{answer: func(_ *http.Request, id string) (int, string) {
		if a, ok := answers[id]; ok {
			return 200, a
		}
		return 200, profile("person "+id, "")
	}}
	got := names(t, d, slackapi.NewPeople(time.Now), "U1", "U2", "U3", "U4", "U5")
	want := map[string]string{"U1": "Alex Example", "U2": "Robin Example", "U3": "Kim Example", "U5": strings.Repeat("ä", 80)}
	if !maps.Equal(got, want) {
		t.Fatalf("%q", got)
	}
	if got := names(t, d, slackapi.NewPeople(time.Now), append([]string{"U100", "U100"}, people(50, 100)...)...); len(got) != 30 || got["U129"] == "" {
		t.Fatalf("%d names", len(got))
	}
}

func TestNameIsKeptForAnHour(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-9")
	now := time.Now()
	fails := true
	d := &directory{answer: func(_ *http.Request, id string) (int, string) {
		if id == "U2" && fails {
			return 500, ""
		}
		return 200, profile("Name "+id, "")
	}}
	p := slackapi.NewPeople(func() time.Time { return now })
	if got := names(t, d, p, "U1", "U2"); !maps.Equal(got, map[string]string{"U1": "Name U1"}) {
		t.Fatalf("%q", got)
	}
	fails = false
	if got := names(t, d, p, "U1", "U2"); len(got) != 2 {
		t.Fatalf("%q", got)
	}
	slices.Sort(d.asked)
	if !slices.Equal(d.asked, []string{"U1", "U2", "U2"}) {
		t.Fatalf("asked for %q", d.asked)
	}
	now = now.Add(time.Hour)
	names(t, d, p, "U1")
	if len(d.asked) != 4 {
		t.Fatalf("asked for %q", d.asked)
	}
}

func TestNamesNeverHoldUpARequest(t *testing.T) {
	spec.Covers(t, "CTX-9")
	synctest.Test(t, func(t *testing.T) {
		d := &directory{answer: func(r *http.Request, _ string) (int, string) {
			<-r.Context().Done()
			return 0, ""
		}}
		start := time.Now()
		if got := names(t, d, slackapi.NewPeople(time.Now), people(30, 1)...); len(got) != 0 {
			t.Fatalf("%q", got)
		}
		if took := time.Since(start); took > 4*time.Second {
			t.Fatalf("waited %s", took)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		limited := true
		d := &directory{answer: func(_ *http.Request, id string) (int, string) {
			if limited {
				time.Sleep(time.Millisecond)
				return 429, ""
			}
			return 200, profile("Name "+id, "")
		}}
		p := slackapi.NewPeople(time.Now)
		names(t, d, p, people(30, 1)...)
		limited = false
		names(t, d, p, "U1")
		if len(d.asked) > 3 {
			t.Fatalf("%d lookups during a rate limit", len(d.asked))
		}
		time.Sleep(30 * time.Second)
		if got := names(t, d, p, "U1"); got["U1"] != "Name U1" {
			t.Fatalf("%q after the rate limit", got)
		}
	})
}
