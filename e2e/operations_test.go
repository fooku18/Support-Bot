package e2e

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/db/dbtest"
	"lumi/internal/integrations/web"
	"lumi/internal/spec"
)

func TestSettingsAreCheckedWithoutDatabaseAndNetwork(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-1", "OPS-2")
	w := world.New(t)
	w.Env["DATABASE_URL"], w.Env["HTTPS_PROXY"] = "postgres://lumi:synthetic-password@127.0.0.1:1/lumi", "http://127.0.0.1:1"
	if got := w.Run("", "check"); got.Code != 0 || !strings.Contains(got.Err, "the settings are complete") {
		t.Fatalf("good settings: %+v", got)
	}
	w.Env["ENCRYPTION_KEY"], w.Env["MODEL_CATALOG"] = "synthetic-short-key", ""
	for _, command := range []string{"check", "serve"} {
		got := w.Run("", command)
		if got.Code != 1 || !strings.Contains(got.Err, "ENCRYPTION_KEY") || !strings.Contains(got.Err, "MODEL_CATALOG is not set") || strings.Contains(got.Err, "synthetic") {
			t.Errorf("lumi %s with two wrong settings: %+v", command, got)
		}
	}
}

func TestAServerThatCannotWorkDoesNotStart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-3", "OPS-4", "OPS-25")
	w := world.New(t)
	refused := func(why string) {
		t.Helper()
		if got := w.Run("", "serve"); got.Code != 1 || !strings.Contains(got.Err, why) {
			t.Errorf("want a refusal with %q, got %+v", why, got)
		}
	}
	good := maps.Clone(w.Env)
	before := w.Start()
	w.Env["DATABASE_URL"] = "postgres://lumi:synthetic-password@127.0.0.1:1/lumi?connect_timeout=2"
	refused("check DATABASE_URL and that PostgreSQL runs")
	w.Env = maps.Clone(good)
	w.Env["ENCRYPTION_KEY"] = strings.Repeat("ab", 32)
	refused("ENCRYPTION_KEY opens none of the stored credentials")
	w.Env = maps.Clone(good)
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_POD_TEMPLATE"] = "x", "{apiVersion: v1, kind: Pod, spec: {runtimeClassName: gvisor, containers: [{name: sandbox}], volumes: [{name: workspace}]}}"
	refused("SANDBOX_POD_TEMPLATE needs the server to run in a pod")
	w.Env = good
	name := ""
	if err := w.DB.QueryRow(t.Context(), "delete from schema_migrations where name = (select max(name) from schema_migrations) returning name").Scan(&name); err != nil {
		t.Fatal(err)
	}
	refused("the database lacks " + name + "; run `lumi migrate` first")
	if _, err := w.DB.Exec(t.Context(), "insert into schema_migrations (name) values ($1), ('9999_later')", name); err != nil {
		t.Fatal(err)
	}
	if status, err := before.Get("/healthz"); err != nil || status != 200 {
		t.Errorf("the server that works beside those that cannot: %d %v", status, err)
	}
	before.Stop()
	if p := w.Start(); !strings.Contains(p.Log(), "9999_later") {
		t.Error("the log does not name the migration of a newer version")
	}
}

func TestTheLogSaysWhyTheProcessEnded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-8", "OPS-28")
	w := world.New(t)
	says := func(log string, reasons ...string) {
		t.Helper()
		var why []string
		for line := range strings.Lines(log) {
			var one struct{ Level, Msg, Error string }
			if err := json.Unmarshal([]byte(line), &one); err != nil {
				t.Errorf("a line of the log is not JSON: %s", line)
			}
			if one.Level == "ERROR" && one.Msg == "the process ends" {
				why = append(why, one.Error)
			}
		}
		if len(why) != 1 {
			t.Fatalf("%d lines say why the process ended:\n%s", len(why), log)
		}
		for _, reason := range reasons {
			if !strings.Contains(why[0], reason) {
				t.Errorf("the reason lacks %q: %s", reason, why[0])
			}
		}
	}
	p := w.Start()
	if _, err := w.DB.Exec(t.Context(), "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())"); err != nil {
		t.Fatal(err)
	}
	says(p.Ended(), "lost the lock that makes this the only working process")
	says(world.Egress(t, map[string]string{"EGRESS_HOSTS": "https://registry.example.com"}).Ended(), "EGRESS_HOSTS: entry 1 ")
	w.Env["ENCRYPTION_KEY"], w.Env["MODEL_CATALOG"] = "synthetic-short-key", ""
	says(w.Launch().Ended(), "ENCRYPTION_KEY", "MODEL_CATALOG is not set")
	if got := w.Run("", "check"); !strings.HasPrefix(got.Err, "lumi: ") {
		t.Errorf("on a terminal: %s", got.Err)
	}
}

func TestTheOperatorSeesWhatTheBotDoes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-6", "OPS-7", "OPS-8", "OPS-27", "OPS-33", "OPS-34")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	w.Slack.AddUser(fakeslack.User{ID: "U0E2EP9999", Name: "marker-result"})
	p := w.Start()
	p.Until("the connection to Slack", func() bool {
		_, got, _ := p.Read("/readyz")
		return strings.Contains(got, `"slack":true`)
	})
	if alive, err := p.Get("/livez"); err != nil || alive != 200 {
		t.Errorf("/livez: %d %v", alive, err)
	}
	if status, got, err := p.Read("/readyz"); err != nil || status != 200 || strings.TrimSpace(got) != `{"database":true,"slack":true,"working":true}` {
		t.Errorf("/readyz: %d %s (%v)", status, got, err)
	}
	thread := w.Say(channel, user, "", "marker-question\nSTUB_TOOL slack_get_user {\"user\":\"U0E2EP9999\"}\nSTUB_REPLY marker-answer")
	if text := w.Await(channel, thread, 1)[0].Plain(); !strings.Contains(text, "marker-result") || !strings.Contains(text, "marker-answer") {
		t.Fatalf("answer: %s", text)
	}
	p.Until("the line of the request", func() bool { return strings.Contains(p.Log(), "request finished") })
	var finished, stepped, called []map[string]any
	for line := range strings.Lines(p.Log()) {
		var one map[string]any
		if err := json.Unmarshal([]byte(line), &one); err != nil {
			t.Fatalf("a line of the log is not JSON: %s", line)
		}
		switch one["msg"] {
		case "request finished":
			finished = append(finished, one)
		case "model step":
			stepped = append(stepped, one)
		case "tool call":
			called = append(called, one)
		}
	}
	if len(finished) != 1 || len(stepped) != 3 || len(called) != 2 {
		t.Fatalf("%d lines for the request, %d for its steps and %d for its calls", len(finished), len(stepped), len(called))
	}
	want := map[string]any{"channel": channel, "thread": thread, "user": user, "kind": "mention", "outcome": "answer", "model": "sonnet", "steps": 3.0, "tools": 2.0, "tools_failed": 0.0}
	for name, value := range want {
		if finished[0][name] != value {
			t.Errorf("%s is %v, want %v", name, finished[0][name], value)
		}
	}
	for _, name := range []string{"input", "output", "took_s"} {
		if n, _ := finished[0][name].(float64); n <= 0 {
			t.Errorf("%s is %v", name, finished[0][name])
		}
	}
	if size, _ := called[1]["bytes"].(float64); called[1]["tool"] != "slack_get_user" || called[1]["failed"] != false || size <= 0 {
		t.Errorf("the call: %v", called[1])
	}
	if tokens, _ := stepped[0]["input"].(float64); stepped[0]["model"] != "sonnet" || tokens <= 0 {
		t.Errorf("the first step: %v", stepped[0])
	}
	for _, one := range append(stepped, called...) {
		if _, timed := one["ms"].(float64); !timed || one["run"] != finished[0]["run"] {
			t.Errorf("a line without its time or its run: %v", one)
		}
	}
	for i, one := range stepped {
		same, compared := one["prefix_same"]
		if one["tools_hash"] != stepped[0]["tools_hash"] || one["system_hash"] != stepped[0]["system_hash"] || one["tool_choice"] != "auto" || compared != (i > 0) || compared && same != true {
			t.Errorf("step %d does not begin like the one before: %v", i+1, one)
		}
		for _, name := range []string{"tools_hash", "system_hash", "messages_hash"} {
			if hash, _ := one[name].(string); len(hash) != 12 {
				t.Errorf("%s is %v", name, one[name])
			}
		}
	}
	if strings.Contains(p.Log(), "marker-") {
		t.Errorf("the log holds what somebody wrote:\n%s", p.Log())
	}
}

func TestARequestThatKillsTheProcessIsGivenUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-12")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	other, colleague := w.Channel("other")
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "too large") {
			return &fakemodel.Reply{Hold: time.Minute}
		}
		return nil
	})
	var thread string
	for i := range 3 {
		p := w.Start()
		if i == 0 {
			thread = w.Say(channel, user, "", "too large")
		}
		p.Until("the model request", func() bool { return len(w.Model.Requests()) == i+1 })
		p.Kill()
	}
	w.Start()
	if text := w.Await(channel, thread, 1)[0].Plain(); !strings.Contains(text, "Something went wrong") {
		t.Errorf("answer: %s", text)
	}
	if n := len(w.Model.Requests()); n != 3 {
		t.Errorf("%d model requests", n)
	}
	w.Await(other, w.Say(other, colleague, "", "STUB_REPLY still here"), 1)
}

func TestAFullDiskCostsNothingAndIsSeen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-23", "OPS-6")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	tables := []string{"messages", "model_requests", "tool_results"}
	sql := func(text string) {
		if _, err := w.DB.Exec(context.Background(), text); err != nil {
			t.Error(err)
		}
	}
	sql("create function no_space() returns trigger language plpgsql as $$ begin raise exception 'could not extend file' using errcode = '53100'; end $$")
	fill := sync.OnceFunc(func() {
		for _, table := range tables {
			sql("create trigger no_space before insert on " + table + " for each row execute function no_space()")
		}
	})
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		fill()
		return nil
	})
	p := w.Start()
	thread := w.Say(channel, user, "", "STUB_TOOL slack_get_user {\"user\":\""+user+"\"}\nSTUB_REPLY there is space again")
	p.Until("three tries to store the step", func() bool {
		return strings.Count(p.Log(), "the database answers but does not store; the run waits") > 2 || len(w.Model.Requests()) > 1
	})
	if n := len(w.Model.Requests()); n != 1 {
		t.Errorf("%d model requests although no step could be stored", n)
	}
	if status, got, err := p.Read("/readyz"); err != nil || status != 503 || !strings.Contains(got, `"database":false`) {
		t.Errorf("/readyz while the disk is full: %d %s (%v)", status, got, err)
	}
	for _, table := range tables {
		sql("drop trigger no_space on " + table)
	}
	if text := w.Await(channel, thread, 1)[0].Plain(); !strings.Contains(text, "there is space again") {
		t.Errorf("answer: %s", text)
	}
	if n := len(w.Model.Requests()); n != 3 {
		t.Errorf("%d model requests, want 3", n)
	}
	if status, got, err := p.Read("/readyz"); err != nil || status != 200 {
		t.Errorf("/readyz with space again: %d %s (%v)", status, got, err)
	}
}

func TestAStopIsQuickAndLosesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-13")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	begun := make(chan struct{}, 10)
	w.Slack.SetFault(func(method string, params url.Values) *fakeslack.Fault {
		if method != "chat.postMessage" || !strings.Contains(params.Encode(), "slow+answer") {
			return nil
		}
		begun <- struct{}{}
		return &fakeslack.Fault{Hold: make(chan struct{})}
	})
	p := w.Start()
	slow := w.Say(channel, user, "", "STUB_REPLY slow answer")
	<-begun
	start := time.Now()
	p.Stop()
	if took := time.Since(start); took > patience.For(5*time.Second) {
		t.Errorf("a stop while Slack takes an answer took %s", took)
	}
	w.Slack.SetFault(nil)
	between := w.Say(channel, user, "", "STUB_REPLY sent in between")
	w.Start()
	w.Slack.Redeliver()
	w.Await(channel, between, 1)
	w.Await(channel, slow, 1)
	time.Sleep(time.Second)
	if n := len(w.Answers(channel, slow)); n != 1 {
		t.Errorf("%d answers to the request whose answer was under way", n)
	}
}

func TestABackupIsCompleteAndRepeatsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-16", "OPS-17")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	before := w.Say(channel, user, "", "STUB_REPLY the code is 4711")
	w.Await(channel, before, 1)
	resume := w.Model.Pause()
	open := w.Say(channel, user, "", "STUB_REPLY finished after the backup")
	p.Until("the open request", func() bool { return w.Asked("finished after the backup") })
	p.Kill()
	resume()
	for _, table := range tables(t, w) {
		var content string
		if err := w.DB.QueryRow(t.Context(), "select coalesce(string_agg(t::text, ''), '') from "+table+" t").Scan(&content); err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{fakeslack.BotToken, w.Env["ENCRYPTION_KEY"]} {
			if strings.Contains(content, secret) || strings.Contains(content, hex.EncodeToString([]byte(secret))) {
				t.Errorf("everybody who has the backup can read a credential in %s", table)
			}
		}
	}
	backup := dbtest.Copy(t, w.DB)
	p = w.Start()
	w.Await(channel, open, 1)
	p.Stop()
	w.Env["DATABASE_URL"] = backup
	restored := w.Start()
	restored.Until("the thread in the log", func() bool {
		return strings.Contains(restored.Log(), `"msg":"request of the backup not continued"`) && strings.Contains(restored.Log(), open)
	})
	w.Say(channel, user, before, "STUB_RECALL code is \\d+")
	text := w.Await(channel, before, 2)[1].Plain()
	if !strings.Contains(text, "code is 4711") {
		t.Errorf("the restored conversation is lost: %s", text)
	}
	if n := len(w.Answers(channel, open)); n != 1 {
		t.Errorf("%d answers to the request that was open in the backup", n)
	}
}

type traced struct {
	Outcome, Answer, Model, Channel string
	ModelID                         string `json:"model_id"`
	Seconds                         float64
	Total                           struct{ Input, Output int64 }
	Steps                           []struct {
		Calls []struct {
			Tool, Result string
			Input        json.RawMessage
			Seconds      float64
		}
	}
	Requests     []struct{ Outcome string } `json:"model_requests"`
	Instructions []string
	Tools        []string
}

func TestAQuestionOnTheTerminal(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-18", "OPS-19", "OPS-20", "OPS-21")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	admin := world.Admin{World: w}
	for _, err := range []error{admin.Prompt(channel, "Answer like a pirate."), admin.Model(channel, "opus")} {
		if err != nil {
			t.Fatal(err)
		}
	}
	w.Slack.AddUser(fakeslack.User{ID: "U0E2EP9999", Name: "somebody"})
	p := w.Start()
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY hello"), 1)
	p.Until("the end of the request", func() bool {
		return strings.Contains(p.Log(), "request finished") && len(w.Slack.Calls("reactions.remove")) == 1 && rows(t, w)["progress"] == 0
	})
	posted, before := writes(w), rows(t, w)

	question := "STUB_TOOL slack_get_user {\"user\":\"U0E2EP9999\"}\nSTUB_SYSTEM like a pirate\nSTUB_REPLY the end"
	got := w.Run("", "ask", "-channel", channel, "-json", question)
	var trace traced
	if err := json.Unmarshal([]byte(got.Out), &trace); err != nil || got.Code != 0 {
		t.Fatalf("%v: %+v", err, got)
	}
	if trace.Outcome != "answer" || !strings.Contains(trace.Answer, "the end") || !strings.Contains(trace.Answer, "STUB_SYSTEM like a pirate") {
		t.Errorf("answer: %s", trace.Answer)
	}
	if trace.Model != "opus" || trace.ModelID != "claude-opus-5-5" || trace.Channel != channel || trace.Seconds <= 0 || trace.Total.Input == 0 || trace.Total.Output == 0 || len(trace.Requests) != 3 {
		t.Errorf("trace: %+v", trace)
	}
	if len(trace.Steps) != 3 || len(trace.Steps[1].Calls) != 1 {
		t.Fatalf("steps: %+v", trace.Steps)
	}
	call := trace.Steps[1].Calls[0]
	if call.Tool != "slack_get_user" || !strings.Contains(call.Result, "somebody") || !strings.Contains(string(call.Input), "U0E2EP9999") || call.Seconds <= 0 {
		t.Errorf("call: %+v", call)
	}
	if !strings.Contains(strings.Join(trace.Instructions, "\n"), "Answer like a pirate.") || !slices.Contains(trace.Tools, "slack_get_user") {
		t.Errorf("what the model read: %v %v", trace.Instructions, trace.Tools)
	}

	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"] = "registry.example.com/sandbox:1", "sandboxes"
	got = w.Run(question, "ask", "-channel", channel, "-model", "sonnet", "-effort", "low", "-")
	for _, part := range []string{"at most 150 steps and 3600 seconds", "# Answer\n\nSTUB_TOOL_RESULT", "sonnet (claude-sonnet-5-5), effort low, 3 steps", "Loaded: slack_get_user", "Call of `slack_get_user`", "somebody", "| together |", "Answer like a pirate.", "Tools: "} {
		if !strings.Contains(got.Out, part) {
			t.Errorf("the Markdown lacks %q:\n%.2000s", part, got.Out)
		}
	}
	if after := writes(w); !slices.Equal(after, posted) {
		t.Errorf("lumi ask wrote to Slack: %v", after[len(posted):])
	}
	after := rows(t, w)
	if after["model_requests"] != before["model_requests"]+6 {
		t.Errorf("%d rows in the ledger, %d before", after["model_requests"], before["model_requests"])
	}
	delete(after, "model_requests")
	delete(before, "model_requests")
	if !maps.Equal(after, before) {
		t.Errorf("rows left: %v, before %v", after, before)
	}
	var others int
	if err := w.DB.QueryRow(t.Context(), "select count(*) from model_requests where purpose = 'ask' and thread_ts = ''").Scan(&others); err != nil || others != 6 {
		t.Errorf("%d rows with the purpose ask (%v)", others, err)
	}
	if n := strings.Count(p.Log(), "request finished"); n != 1 {
		t.Errorf("the server saw %d requests", n)
	}
	link := fakeslack.Permalink(channel, w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Text: "disk full on db-3"}), "")
	if got := w.Run("", "ask", "-channel", channel, `STUB_TOOL slack_read_message {"permalink":"`+link+`"}`); !strings.Contains(got.Out, "disk full on db-3") {
		t.Errorf("a link to a message is not read: %s\n%.3000s", got.Err, got.Out)
	}
	got = w.Run("", "ask", "-channel", channel, `STUB_TOOL slack_channel_threads {}`)
	if !strings.Contains(got.Out, "STUB_ERROR no tool slack_channel_threads") || strings.Contains(got.Out, "- `slack_channel_threads`:") || strings.Contains(got.Out, "disk full on db-3") {
		t.Errorf("a question on the terminal lists the threads of the channel: %s\n%.3000s", got.Err, got.Out)
	}
}

func TestAQuestionWithAWebPageAndWithoutABudget(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-19", "OPS-22", "MDL-37")
	w := world.New(t)
	channel, _ := w.Channel("alerts")
	w.Proxy.Handle("generativelanguage.googleapis.com", http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		io.WriteString(out, `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"The port is 8123."}]},
			"urlContextMetadata":{"urlMetadata":[{"retrievedUrl":"https://docs.example.com/guide","urlRetrievalStatus":"URL_RETRIEVAL_STATUS_SUCCESS"}]}}]}`)
	}))
	w.Env["PAGE_READER_MODEL"], w.Env["PAGE_READER_API_KEY"] = "gemini-flash", "synthetic-reader-key"
	kind := web.Reading(web.Pages{}).Kind
	reads, err := rig.Connect(t.Context(), w.Settings, kind, kind.Title, nil, nil)
	if err == nil {
		_, err = w.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, channel, map[string]string{kind.Name: reads.ID})
	}
	if err != nil {
		t.Fatal(err)
	}
	question := `STUB_TOOL web_fetch {"url":"https://docs.example.com/guide","question":"What is the port?"}`
	if got := w.Run("", "ask", "-channel", channel, question); got.Code != 0 || !strings.Contains(got.Out, "The port is 8123.") {
		t.Errorf("a page behind a link in the question is not read: %s\n%.3000s", got.Err, got.Out)
	}
	var rows int
	if err := w.DB.QueryRow(t.Context(), "select count(*) from model_requests").Scan(&rows); err != nil {
		t.Fatal(err)
	}
	asked := len(w.Model.Requests())
	if rows != asked {
		t.Errorf("%d rows for %d requests to the model and a page that was read", rows, asked)
	}
	if err := (world.Admin{World: w}).Budget(channel, "0"); err != nil {
		t.Fatal(err)
	}
	if got := w.Run("", "ask", "-channel", channel, "go"); got.Code != 1 || !strings.Contains(got.Err, "This channel has used its monthly budget.") || len(w.Model.Requests()) != asked {
		t.Errorf("a question in a channel without a budget: %+v", got)
	}
}

func TestAQuestionWithoutAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-19", "OPS-20", "OPS-22")
	w := world.New(t)
	got := w.Run("", "ask", "STUB_ASK Which project?")
	if got.Code != 0 || !strings.Contains(got.Out, "# The model asks\n\nWhich project?") || !strings.Contains(got.Out, "claude-sonnet-5-5") {
		t.Errorf("a question of the model: %d %s\n%.2000s", got.Code, got.Err, got.Out)
	}
	if strings.Contains(got.Out, "- `slack_") {
		t.Error("without a channel there are tools of a connection")
	}
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	if got := w.Run("", "ask", "go"); got.Code != 1 || !strings.Contains(got.Out, "# No answer") || !strings.Contains(got.Err, "no answer: ") || strings.Contains(got.Out, "Mention me") {
		t.Errorf("a refusal of the provider: %d %s\n%.2000s", got.Code, got.Err, got.Out)
	}
	for _, wrong := range []struct{ args, why string }{
		{"-channel C0E2EC9999 go", "the bot is not turned on in the channel C0E2EC9999"},
		{"-model gone go", "names no entry of MODEL_CATALOG"},
		{"-effort huge go", "-effort must be one of low"},
		{"", "there is no question"},
	} {
		if got := w.Run("", append([]string{"ask"}, strings.Fields(wrong.args)...)...); got.Code != 1 || !strings.Contains(got.Err, wrong.why) {
			t.Errorf("lumi ask %s: %+v", wrong.args, got)
		}
	}
	if n := writes(w); len(n) != 0 {
		t.Errorf("lumi ask wrote to Slack: %v", n)
	}
}

func writes(w *world.World) []string {
	var out []string
	for _, method := range []string{"chat.postMessage", "chat.postEphemeral", "chat.update", "chat.delete", "reactions.add", "reactions.remove", "assistant.threads.setStatus", "files.getUploadURLExternal", "files.completeUploadExternal"} {
		for _, c := range w.Slack.Calls(method) {
			out = append(out, fmt.Sprint(method, " ", c.At))
		}
	}
	return out
}

func tables(t *testing.T, w *world.World) []string {
	t.Helper()
	found, err := w.DB.Query(t.Context(), "select quote_ident(tablename) from pg_tables where schemaname = 'public'")
	if err != nil {
		t.Fatal(err)
	}
	names, err := pgx.CollectRows(found, pgx.RowTo[string])
	if err != nil || len(names) < 10 {
		t.Fatalf("tables: %v (%v)", names, err)
	}
	return names
}

func rows(t *testing.T, w *world.World) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, name := range tables(t, w) {
		var n int
		if err := w.DB.QueryRow(t.Context(), "select count(*) from "+name).Scan(&n); err != nil {
			t.Fatal(err)
		}
		out[name] = n
	}
	return out
}

func TestTheServerNeedsNoTableOfItsOwn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-24")
	w := world.New(t)
	document, err := os.ReadFile("../docs/operations.md")
	if err != nil {
		t.Fatal(err)
	}
	_, rest, _ := strings.Cut(string(document), "```sql\ncreate role lumi_server")
	sql, _, _ := strings.Cut(rest, "```")
	role := "lumi_" + strings.ToLower(rand.Text())
	sql = strings.NewReplacer("lumi_server", role, "…", "synthetic").Replace("create role lumi_server" + sql)
	if _, err := w.DB.Exec(t.Context(), sql); err != nil {
		t.Fatalf("the statements of docs/operations.md: %v\n%s", err, sql)
	}
	t.Cleanup(func() {
		if _, err := w.DB.Exec(context.Background(), "drop owned by "+role+"; drop role "+role); err != nil {
			t.Error(err)
		}
	})
	owner := w.Env["DATABASE_URL"]
	address, err := url.Parse(owner)
	if err != nil {
		t.Fatal(err)
	}
	address.User = url.UserPassword(role, "synthetic")
	w.Env["DATABASE_URL"] = address.String()
	if got := w.Run("", "migrate"); got.Code == 0 {
		t.Error("the role of the server may migrate")
	}
	channel, user := w.Channel("alerts")
	p := w.Start()
	thread := w.Say(channel, user, "", "STUB_REPLY the code is 4711")
	w.Await(channel, thread, 1)
	p.Stop()
	w.Env["DATABASE_URL"] = owner
	if got := w.Run("", "migrate"); got.Code != 0 {
		t.Errorf("lumi migrate as the owner: %+v", got)
	}
}
