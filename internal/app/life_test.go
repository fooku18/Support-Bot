package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/patience"
	"lumi/internal/crash"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

func TestBackgroundWorkStartsAgain(t *testing.T) {
	spec.Covers(t, "OPS-11")
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		began, starts := time.Now(), []time.Duration{}
		var out strings.Builder
		keepGoing(ctx, NewLog(&out), "the test", func(ctx context.Context) {
			starts = append(starts, time.Since(began))
			if len(starts) < 3 {
				panic("a bug")
			}
			stop()
		})
		if fmt.Sprint(starts) != "[0s 1m0s 2m0s]" || strings.Count(out.String(), `"work":"the test"`) != 2 {
			t.Errorf("started at %v:\n%s", starts, out.String())
		}
	})
}

func TestTheLogNamesThePlaceOfACrash(t *testing.T) {
	spec.Covers(t, "OPS-9")
	var out strings.Builder
	NewLog(&out).Error("run crashed", "run", "one", "error", fmt.Errorf("wrapped: %w", crash.Guard(func() error { panic("DB_PASSWORD=fake") })))
	var line map[string]string
	if err := json.Unmarshal([]byte(out.String()), &line); err != nil {
		t.Fatal(err)
	}
	if line["error"] != "DB_PASSWORD=[redacted]" || !strings.Contains(line["stack"], "TestTheLogNamesThePlaceOfACrash") || line["run"] != "one" {
		t.Errorf("logged %v", line)
	}
}

func TestARestoredCopyContinuesNothing(t *testing.T) {
	spec.Covers(t, "OPS-12", "OPS-17")
	d := dbtest.New(t)
	exec := func(sql string) {
		t.Helper()
		if _, err := d.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	const state = `select (select string_agg(state || ' ' || outcome || ' ' || crashes || ' ' || retry, ', ' order by thread_ts) from runs)
		|| '; ' || (select count(*) from slack_events where handled_at is null and payload <> '{}') || '; ' || (select stopped::text from installation)`
	is := func(when, want string) {
		t.Helper()
		var got string
		if err := d.QueryRow(t.Context(), state).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: %s, want %s (%v)", when, got, want, err)
		}
	}
	var out strings.Builder
	log := NewLog(&out)
	start := func() {
		t.Helper()
		if err := arrive(t.Context(), d, log); err != nil {
			t.Fatal(err)
		}
	}
	exec(`with c as (insert into conversations (team_id, channel_id, thread_ts) values ('T0E2E', 'C0E2EC0001', '1'), ('T0E2E', 'C0E2EC0001', '2'), ('T0E2E', 'C0E2EC0001', '3'), ('T0E2E', 'C0E2EC0001', '4') returning id, thread_ts)
		insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, retry)
		select thread_ts, 'mention', id, 'T0E2E', 'C0E2EC0001', thread_ts, 'U0E2EP0001', thread_ts, 'x', (array['working', 'waiting', 'answered', 'done'])[thread_ts::int],
			(array['', '', 'answer', 'failed'])[thread_ts::int], thread_ts = '4' from c`)
	exec(`insert into slack_events (id, lane, payload) values ('mention:T0E2E:C0E2EC0001:5', 'x', '{"event":{}}')`)
	start()
	is("first start", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	start()
	is("after a crash", "working  1 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	leave(d, log)
	is("after a stop", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; true")
	start()
	is("after a start", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	exec("update installation set home = 'another'")
	out.Reset()
	start()
	is("on a copy", "done withheld 0 false, done withheld 0 false, done withheld 0 false, done failed 0 true; 0; false")
	if n := strings.Count(out.String(), `"channel":"C0E2EC0001","thread":"`); n != 3 || !strings.Contains(out.String(), "restored copy") {
		t.Errorf("the log names %d threads, want 3:\n%s", n, out.String())
	}
	out.Reset()
	start()
	if strings.Contains(out.String(), "restored copy") {
		t.Error("the second start on the copy takes it for a copy again")
	}
}

func TestWrongSettingsAreNamedTogether(t *testing.T) {
	spec.Covers(t, "OPS-1")
	env := map[string]string{
		"DATABASE_URL": "postgres://lumi:synthetic secret@db.example.com:x/lumi", "ENCRYPTION_KEY": "synthetic key", "MODEL_CATALOG": `[{"key":"opus","route":"nowhere","model":"m"}]`,
		"MODEL_DEFAULT_KEY": "opus", "SLACK_APP_TOKEN": "xoxb-synthetic", "PAGE_READER_MODEL": "gemini", "LISTEN": "8080", "SANDBOX_NETWORK": "n", "REFUSED_DESTINATIONS": "10.0.0.0/99",
	}
	c, err := ReadConfig(func(name string) string { return env[name] }, func(string) ([]byte, error) { return nil, io.EOF })
	text := fmt.Sprint(errors.Join(err, c.check()))
	for _, want := range []string{"DATABASE_URL is not valid; expected", "ENCRYPTION_KEY: the encryption key must be 32 bytes", `MODEL_CATALOG entry "opus": there is no route "nowhere"`,
		"SLACK_APP_TOKEN must be the app-level token", "PAGE_READER_MODEL and PAGE_READER_API_KEY belong together", "LISTEN must be an address", "SANDBOX_IMAGE is not set", "REFUSED_DESTINATIONS: "} {
		if !strings.Contains(text, want) {
			t.Errorf("the message lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "synthetic") {
		t.Errorf("the message shows a value:\n%s", text)
	}
	c, err = ReadConfig(func(name string) string { return map[string]string{"ENCRYPTION_KEY_FILE": "/missing"}[name] }, func(string) ([]byte, error) { return nil, io.EOF })
	if text = fmt.Sprint(errors.Join(err, c.check())); !strings.Contains(text, "ENCRYPTION_KEY_FILE: the file cannot be read") || strings.Count(text, "is not set (or ") != 3 {
		t.Errorf("without any setting:\n%s", text)
	}
}

func TestOldDataIsDeletedEveryHour(t *testing.T) {
	spec.Covers(t, "OPS-14")
	d := dbtest.New(t)
	if _, err := d.Exec(t.Context(), "insert into slack_events (id, lane, payload, handled_at) values ('old', 'x', '{}', now() - interval '8 days')"); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(t.Context(), patience.For(30*time.Second))
	defer stop()
	go forget(ctx, d, slog.New(slog.DiscardHandler))
	for left := 1; left > 0; time.Sleep(10 * time.Millisecond) {
		if err := d.QueryRow(ctx, "select count(*) from slack_events").Scan(&left); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAServerWithoutItsDatabaseIsNotReady(t *testing.T) {
	spec.Covers(t, "OPS-6")
	d := dbtest.New(t)
	state := &health{db: d, slack: true}
	routes := state.routes(nil, nil)
	ask := func(path string, status int, body string) {
		t.Helper()
		got := httptest.NewRecorder()
		routes.ServeHTTP(got, httptest.NewRequest("GET", path, nil))
		if got.Code != status || strings.TrimSpace(got.Body.String()) != body {
			t.Errorf("%s answers %d %s, want %d %s", path, got.Code, got.Body, status, body)
		}
	}
	ask("/readyz", 200, `{"database":true,"slack":false,"working":false}`)
	state.working.Store(true)
	state.connected.Store(true)
	ask("/readyz", 200, `{"database":true,"slack":true,"working":true}`)
	d.Close()
	ask("/readyz", 503, `{"database":false,"slack":true,"working":true}`)
	ask("/livez", 200, "")
}

func TestACrashOfAPageIsAnError(t *testing.T) {
	spec.Covers(t, "OPS-10")
	var out strings.Builder
	pages := guarded(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/broken" {
			panic("a bug")
		}
		io.WriteString(w, "fine")
	}), NewLog(&out))
	for path, want := range map[string]string{"/": "200 fine", "/broken": "500 Something went wrong here. Try again; if it stays, look into the log of the server.\n"} {
		got := httptest.NewRecorder()
		pages.ServeHTTP(got, httptest.NewRequest("POST", path, nil))
		if text := fmt.Sprint(got.Code, " ", got.Body); text != want {
			t.Errorf("%s: %q", path, text)
		}
	}
	if !strings.Contains(out.String(), `"error":"a bug"`) || !strings.Contains(out.String(), "TestACrashOfAPageIsAnError") {
		t.Errorf("logged %s", &out)
	}
}
