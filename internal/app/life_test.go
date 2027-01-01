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
	"lumi/internal/redact"
	"lumi/internal/spec"
	"lumi/internal/usage"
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
	t.Parallel()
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
	t.Parallel()
	spec.Covers(t, "OPS-12", "OPS-17")
	d := dbtest.New(t)
	exec := func(sql string) {
		t.Helper()
		if _, err := d.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	const atWork = "update runs set at_work = true where state = 'working'"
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
	exec(`insert into folds (run_id, conversation_id, message_ts, line, by_user, created_at, due_at) select id, conversation_id, '5', 'x', user_id, now(), now() from runs where thread_ts = '4'`)
	folds := func(want int) {
		t.Helper()
		var got int
		if err := d.QueryRow(t.Context(), "select count(*) from folds where due_at is not null").Scan(&got); err != nil || got != want {
			t.Fatalf("%d messages are to fold, want %d (%v)", got, want, err)
		}
	}
	exec(`insert into slack_events (id, lane, payload) values ('mention:T0E2E:C0E2EC0001:5', 'x', '{"event":{}}')`)
	start()
	is("first start", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	exec(atWork)
	start()
	is("after a crash", "working  1 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	exec(atWork)
	leave(t.Context(), d, log)
	is("after a stop", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; true")
	start()
	is("after a start", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	leave(t.Context(), d, log)
	exec("update installation set home = ''")
	start()
	is("moved while it was stopped", "working  0 false, waiting  0 false, answered answer 0 false, done failed 0 true; 1; false")
	folds(1)
	exec("update installation set home = 'another'")
	out.Reset()
	start()
	folds(0)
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
	t.Parallel()
	spec.Covers(t, "OPS-1")
	env := map[string]string{
		"DATABASE_URL": "postgres://lumi:synthetic secret@db.example.com:x/lumi", "ENCRYPTION_KEY": "synthetic key", "MODEL_CATALOG": `[{"key":"opus","route":"nowhere","model":"m"}]`,
		"MODEL_DEFAULT_KEY": "opus", "SLACK_APP_TOKEN": "xoxb-synthetic", "PAGE_READER_MODEL": "gemini", "LISTEN": "8080", "SANDBOX_NETWORK": "n", "REFUSED_DESTINATIONS": "10.0.0.0/99",
	}
	c, err := readConfig(func(name string) string { return env[name] }, func(string) ([]byte, error) { return nil, io.EOF })
	text := fmt.Sprint(errors.Join(err, c.check()))
	for _, want := range []string{"DATABASE_URL is not valid: ", "ENCRYPTION_KEY: the encryption key must be 32 bytes", `MODEL_CATALOG entry "opus": there is no route "nowhere"`,
		"SLACK_APP_TOKEN must be the app-level token", "PAGE_READER_MODEL and PAGE_READER_API_KEY belong together", "LISTEN must be an address", "SANDBOX_IMAGE is not set", "REFUSED_DESTINATIONS: "} {
		if !strings.Contains(text, want) {
			t.Errorf("the message lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "synthetic") {
		t.Errorf("the message shows a value:\n%s", text)
	}
	c, err = readConfig(func(name string) string { return map[string]string{"ENCRYPTION_KEY_FILE": "/missing"}[name] }, func(string) ([]byte, error) { return nil, io.EOF })
	if text = fmt.Sprint(errors.Join(err, c.check())); !strings.Contains(text, "ENCRYPTION_KEY_FILE: the file cannot be read") || strings.Count(text, "is not set (or ") != 3 {
		t.Errorf("without any setting:\n%s", text)
	}
}

func TestAWrongSettingSaysWhatItHasToBe(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-1", "OPS-2")
	const encode = "write @ as %40"
	for _, one := range []struct{ name, value, want string }{
		{"DATABASE_URL", " postgres://lumi:synthetic@db.example.com:5432/lumi\n", ""},
		{"DATABASE_URL", "postgres://lumi:syn@thetic/x@db.example.com/lumi", encode},
		{"DATABASE_URL", "postgres://lumi:synthetic@db.example.com:5432", "it names no database"},
		{"DATABASE_URL", "postgres://lumi:synthetic%@db.example.com/lumi", encode},
		{"DATABASE_URL", "postgres://lumi:synthetic@db.example.com:99999/lumi", "check its port"},
		{"DATABASE_URL", "postgres://lumi:synthetic@db.example.com/lumi?sslmode=verify", "sslmode"},
		{"DATABASE_URL", "postgres://lumi:synthetic@db.example.com/lumi?sslmode=verify-full&sslrootcert=/missing/ca.crt", "the file /missing/ca.crt that it names cannot be read"},
		{"DATABASE_URL", "mysql://lumi:synthetic@db.example.com/lumi", "it has to begin with postgres://. It has the form postgres://<user>:<password>@<host>:5432/<name>"},
		{"ENCRYPTION_KEY", strings.Repeat("0a", 32) + "\n", ""},
		{"SLACK_APP_TOKEN", "xapp-synthetic\n", ""},
		{"LISTEN", ":http80", "LISTEN must be an address"},
		{"LISTEN", ":99999", "LISTEN must be an address"},
		{"PAGE_READER_BASE_URL", "gateway.example.com", "PAGE_READER_BASE_URL must be an https address"},
		{"DOCKER_HOST", "synthetic", "DOCKER_HOST: "},
		{"HTTPS_PROXY", "http://synthetic:synthetic@", "HTTPS_PROXY must be an address"},
		{"HTTPS_PROXY", "proxy.example.com:3128", ""},
		{"THREAD_REPLY_MODEL", "gone", `THREAD_REPLY_MODEL "gone" names no entry of MODEL_CATALOG`},
		{"REANSWER_LADDER", `{"claude":["opus","gone"]}`, `REANSWER_LADDER: "gone" in the family "claude" names no entry of MODEL_CATALOG`},
	} {
		env := map[string]string{
			"DATABASE_URL": "postgres://lumi:x@db.example.com/lumi", "ENCRYPTION_KEY": strings.Repeat("0a", 32), "MODEL_CATALOG": `[{"key":"opus","route":"anthropic","model":"m"}]`, "MODEL_DEFAULT_KEY": "opus",
			"NATIVE_ANTHROPIC_API_KEY": "x", "SANDBOX_IMAGE": "x", "SANDBOX_NETWORK": "n", one.name: one.value,
		}
		c, err := readConfig(func(name string) string { return env[name] }, func(string) ([]byte, error) { return nil, io.EOF })
		text := ""
		if err = errors.Join(err, c.check()); err != nil {
			text = redact.Text(err.Error())
		}
		if (text == "") != (one.want == "") || !strings.Contains(text, one.want) || one.name != "DOCKER_HOST" && strings.Contains(text, "thetic") {
			t.Errorf("%s=%q: %q, want %q", one.name, one.value, text, one.want)
		}
		if c.SlackAppToken != strings.TrimSpace(env["SLACK_APP_TOKEN"]) {
			t.Errorf("the token is %q", c.SlackAppToken)
		}
	}
}

func TestOldDataIsDeletedEveryHour(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-14", "ANA-15", "OPC-17", "SET-37")
	d, log := dbtest.New(t), slog.New(slog.DiscardHandler)
	for _, sql := range []string{
		"insert into slack_events (id, lane, payload, handled_at) values ('old', 'x', '{}', now() - interval '8 days')",
		`insert into model_requests (at, purpose, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches)
			values (now() - interval '402 days', 'run', '', '', '', '', '', '', '', '', 'completed', 200, 1, 1, 1, 0, 0, 0)`,
		"insert into workspaces (team_id, bot_user_id, bot_token) values ('T0E2E', 'U0E2EBOT01', '')",
		`insert into operational_notes (team_id, entity_key, status, summary, source_channel_id, source_channel_name, source_run_id, source_kind, created_at, updated_at, expires_at)
			values ('T0E2E', 'service:checkout', 'resolved', 'x', 'C0E2EC0001', 'alerts', gen_random_uuid(), 'bot_triage', now() - interval '2 days', now(), now())`,
		"insert into channels (team_id, channel_id, name) values ('T0E2E', 'C0E2EC0001', 'alerts')",
		"insert into ignored_bots (team_id, channel_id, bot_id, last_seen_at) values ('T0E2E', 'C0E2EC0001', 'B0E2EOTHER', now() - interval '31 days')",
	} {
		if _, err := d.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	ctx, stop := context.WithTimeout(t.Context(), patience.For(30*time.Second))
	defer stop()
	go forget(ctx, d, &usage.Store{DB: d, Log: log}, log)
	for left := 1; left > 0; time.Sleep(10 * time.Millisecond) {
		if err := d.QueryRow(ctx, "select (select count(*) from slack_events) + (select count(*) from model_requests) + (select count(*) from operational_notes) + (select count(*) from ignored_bots)").Scan(&left); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAServerWithoutItsDatabaseIsNotReady(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-6")
	d := dbtest.New(t)
	state := &health{db: d, now: time.Now}
	ask := func(path string, status int, body string) {
		t.Helper()
		answers(t, state, path, status, body)
	}
	state.hears(false)
	ask("/readyz", 200, `{"database":true,"slack":false,"working":false}`)
	state.working.Store(true)
	state.hears(true)
	ask("/readyz", 200, `{"database":true,"slack":true,"working":true}`)
	space := false
	if err := d.Insist(t.Context(), func() (err error) {
		if !space {
			_, err = d.Exec(t.Context(), "do $$ begin raise exception 'no space' using errcode = '53100'; end $$")
		}
		return err
	}, func(error) {
		ask("/readyz", 503, `{"database":false,"slack":true,"working":true}`)
		ask("/healthz", 200, `{"database":true}`)
		space = true
	}); err != nil || !space {
		t.Errorf("the write ended with %v, there is space: %v", err, space)
	}
	ask("/readyz", 200, `{"database":true,"slack":true,"working":true}`)
	d.Close()
	ask("/readyz", 503, `{"database":false,"slack":true,"working":true}`)
	ask("/healthz", 503, `{"database":false}`)
	ask("/livez", 200, "")
}

func answers(t *testing.T, state *health, path string, status int, body string) {
	t.Helper()
	got := httptest.NewRecorder()
	state.routes(nil, nil).ServeHTTP(got, httptest.NewRequest("GET", path, nil))
	if got.Code != status || strings.TrimSpace(got.Body.String()) != body {
		t.Errorf("%s answers %d %s, want %d %s", path, got.Code, got.Body, status, body)
	}
}

func TestABotThatHearsNobodyIsNotReady(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-32")
	const deaf, hearing = `{"database":true,"slack":false,"working":true}`, `{"database":true,"slack":true,"working":true}`
	now := time.Now()
	state := &health{db: dbtest.New(t), now: func() time.Time { return now }}
	state.working.Store(true)
	after := func(wait time.Duration, status int, body string) {
		t.Helper()
		now = now.Add(wait)
		answers(t, state, "/readyz", status, body)
	}
	after(time.Hour, 200, hearing)
	for range 2 {
		state.hears(false)
		after(2*time.Minute, 200, deaf)
		state.hears(false)
		after(time.Minute, 200, deaf)
		after(time.Second, 503, deaf)
		answers(t, state, "/healthz", 200, `{"database":true}`)
		state.hears(true)
		after(time.Hour, 200, hearing)
	}
}

func TestACrashOfAPageIsAnError(t *testing.T) {
	t.Parallel()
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
