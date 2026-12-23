package codemode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type query struct {
	Name string
	N    int
}

type reading func(ctx context.Context, r tool.Request, in query) (tool.Result, error)

type bench struct {
	*rig.Rig
	box          *tool.Toolbox
	dispatch     *tool.Dispatcher
	subject      access.Subject
	conversation string
	run          string
	forge, code  settings.Connection
	latched      atomic.Int32
	made         atomic.Int32
	log          written
}

type written struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (w *written) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *written) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

func newBench(t *testing.T, read reading) *bench {
	b := &bench{Rig: rig.New(t)}
	b.Log = slog.New(slog.NewTextHandler(&b.log, nil))
	reads := func(name string, s tool.Spec) tool.Tool {
		s.Name = name
		s.Input = schema.Object(schema.May("name", schema.String("Name").Like("^[A-Za-z]*$")), schema.May("n", schema.Int("Number")))
		return tool.New(s, func(ctx context.Context, r tool.Request, in query) (tool.Result, error) {
			b.made.Add(1)
			return read(ctx, r, in)
		})
	}
	asking := tool.Asking(tool.Spec{Name: "forge_export", Description: "Read much.", Input: schema.Object(schema.May("n", schema.Int("Number")))},
		func(_ context.Context, _ tool.Request, in query) (*tool.Question, error) {
			if in.N < 100 {
				return nil, nil
			}
			return &tool.Question{Text: "May I read so much?", Choices: []string{"Yes", "No"}}, nil
		}, read)
	of := func(tools ...tool.Tool) func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
		return func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
			return tools, nil
		}
	}
	b.box = &tool.Toolbox{Settings: b.Settings, Log: b.Log, Own: []tool.Tool{reads("update_steps", tool.Spec{Always: true})}, Kinds: []tool.Integration{
		Integration(b.Log),
		{Kind: settings.Kind{Name: "forge", Title: "Forge"}, Tools: of(reads("forge_read", tool.Spec{Description: "Read projects."}), reads("forge-list", tool.Spec{Description: "List pipelines /* all */."}), reads("forge_comment", tool.Spec{Description: "Write a comment.", Writes: true}), asking)},
		{Kind: settings.Kind{Name: "web", Title: "Web"}, Tools: of(reads("web_fetch", tool.Spec{Description: "Read a page.", Public: true}))},
	}}
	b.dispatch = &tool.Dispatcher{Guard: b.Guard, Effects: effect.New(b.DB), Log: b.Log, Latch: func(context.Context, string) error {
		b.latched.Add(1)
		return nil
	}}
	b.subject = b.Ask(rig.Requester, "", "go")
	s := b.subject
	b.Must(b.DB.QueryRow(t.Context(), "insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) returning id", s.Team, s.Channel, s.Thread).Scan(&b.conversation))
	b.Must(b.DB.QueryRow(t.Context(), "insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request) values ($1, 'mention', $2, $3, $4, $5, $6, $1, 'go') returning id",
		s.Source, b.conversation, s.Team, s.Channel, s.Thread, s.User).Scan(&b.run))
	b.code, b.forge = b.connect("codeMode"), b.connect("forge")
	b.connect("web")
	return b
}

func (b *bench) connect(kind string) settings.Connection {
	b.T.Helper()
	c, err := rig.Connect(b.T.Context(), b.Settings, settings.Kind{Name: kind, Title: kind}, kind, nil, nil)
	b.Must(err)
	b.assign(kind, c.ID)
	return c
}

func (b *bench) assign(kind, id string) {
	_, err := b.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{kind: id})
	b.Must(err)
}

func (b *bench) offer(loaded ...string) tool.Offered {
	b.T.Helper()
	var history []llm.Message
	for _, name := range loaded {
		history = append(history, llm.Message{Role: llm.Assistant, Blocks: []llm.Block{{Kind: llm.Call, Name: name}}})
	}
	all, err := b.box.Offer(context.Background(), b.subject.Team, b.subject.Channel, b.run, nil)
	b.Must(err)
	offered := tool.Discover(all.Tools, history)
	offered.System = append(offered.System, all.System...)
	return offered
}

func (b *bench) call(ctx context.Context, name string, input any) (tool.Result, error) {
	raw, err := json.Marshal(input)
	b.Must(err)
	return b.dispatch.Call(ctx, b.offer(name).Tools, name, tool.Request{Subject: b.subject, Run: b.run, Conversation: b.conversation, Call: "c1", Input: raw})
}

func (b *bench) script(program string) string {
	b.T.Helper()
	result, err := b.call(b.T.Context(), "execute_typescript", map[string]string{"code": program})
	b.Must(err)
	var out outcome
	if json.Unmarshal([]byte(result.Text), &out) == nil && out.Success == result.Error {
		b.T.Errorf("error=%v for %s", result.Error, result.Text)
	}
	return result.Text
}

func (b *bench) is(program, want string) {
	b.T.Helper()
	if got := b.script(program); got != want {
		b.T.Errorf("%.300s\n got  %.600s\n want %s", program, got, want)
	}
}

func says(text string) reading {
	return func(context.Context, tool.Request, query) (tool.Result, error) { return tool.Result{Text: text}, nil }
}

func names(tools []tool.Tool) string {
	var out []string
	for _, t := range tools {
		out = append(out, t.Name)
	}
	return strings.Join(out, " ")
}

func TestACallUsesItsConnection(t *testing.T) {
	spec.Covers(t, "SET-28")
	b := newBench(t, func(context.Context, tool.Request, query) (tool.Result, error) {
		return tool.Result{}, fmt.Errorf("the forge answered 502")
	})
	b.Must(b.box.Check(t.Context(), b.forge))
	b.script("return 1")
	if code, forge := b.UsedIn("codeMode"), b.UsedIn("forge"); code != rig.Channel || forge != "" {
		t.Errorf("after a script without a read Code Mode was used in %q and the forge in %q", code, forge)
	}
	b.script("return await external_forge_read({})")
	if forge, web := b.UsedIn("forge"), b.UsedIn("web"); forge != rig.Channel || web != "" {
		t.Errorf("after a read that failed the forge was used in %q and the web in %q", forge, web)
	}
	offered := b.offer("forge_read").Tools
	_, err := b.DB.Exec(t.Context(), "alter table connections rename column used_in to gone")
	b.Must(err)
	result, err := b.dispatch.Call(t.Context(), offered, "forge_read", tool.Request{Subject: b.subject, Run: b.run, Conversation: b.conversation, Call: "c2", Input: json.RawMessage("{}")})
	b.Must(err)
	if !strings.Contains(result.Text, "the forge answered 502") || !strings.Contains(b.log.String(), "use of a connection not stored") {
		t.Errorf("a use that cannot be stored: %q, and the log %s", result.Text, b.log.String())
	}
}

func TestCodeModeIsOfferedForReads(t *testing.T) {
	spec.Covers(t, "JSM-1", "JSM-3")
	b := newBench(t, says("ok"))
	note := "Projects of the shop only."
	_, err := b.Settings.SaveConnection(t.Context(), rig.Actor, fakeslack.TeamID, b.forge.ID, settings.Kind{Name: "forge", Title: "Forge"}, settings.Edit{Note: &note})
	b.Must(err)
	list := strings.Join(b.offer().System, "\n")
	if !strings.Contains(list, "- `execute_typescript`: Execute a TypeScript program that orchestrates the available tools in a sandbox. Prefer this over") {
		t.Errorf("the list of tools: %s", list)
	}
	for query, found := range map[string]bool{"typescript program": true, "projects shop": false, "list pipelines": false} {
		result, err := b.call(t.Context(), "search_tools", map[string]string{"query": query})
		b.Must(err)
		if strings.Contains(result.Text, `"execute_typescript"`) != found || strings.Contains(result.Text, "declare function") {
			t.Errorf("%q finds %s", query, result.Text)
		}
	}
	description := b.offer("execute_typescript").Tools[2].Description
	for _, want := range []string{
		"/** Read projects.\n\nWorkspace admin note: Projects of the shop only. */\ndeclare function external_forge_read(input: { name?: string; n?: number }): Promise<unknown>;",
		"/** List pipelines /* all * /.\n\nWorkspace admin note: Projects of the shop only. */\ndeclare function external_forge_list(",
		"Rules:\n- Call the available tools via the `external_*` functions declared below.",
		"Every external_* function resolves to { ok: true, data }",
	} {
		if !strings.Contains(description, want) {
			t.Errorf("the description lacks %q:\n%s", want, description)
		}
	}
	b.assign("forge", "")
	if got := names(b.offer("execute_typescript", "web_fetch").Tools); got != "search_tools update_steps web_fetch" {
		t.Errorf("with nothing to read from a script the channel has %s", got)
	}
	b.assign("forge", b.forge.ID)
	b.assign("codeMode", "")
	if got := names(b.offer("execute_typescript", "forge_read").Tools); got != "search_tools update_steps forge_read" {
		t.Errorf("without Code Mode the channel has %s", got)
	}
}

func TestSignaturesAreTypeScript(t *testing.T) {
	spec.Covers(t, "JSM-3")
	input := schema.Object(
		schema.Need("state", schema.String("State").OneOf("open", `a "b"`)),
		schema.May("labels", schema.List("Labels", schema.String("Label"))),
		schema.May("states", schema.List("States", schema.String("State").OneOf("x", "y"))),
		schema.Need("page size", schema.Int("Size")),
		schema.May("range", schema.Object(schema.Need("from", schema.Number("From")), schema.Need("exact", schema.Bool("Exact")))),
		schema.May("none", schema.Object()),
		schema.May("arguments", schema.Free("Arguments")),
	)
	want := `{ state: "open" | "a \"b\""; labels?: string[]; states?: Array<"x" | "y">; "page size": number; range?: { from: number; exact: boolean }; none?: {}; arguments?: Record<string, unknown> }`
	if got := input.TypeScript(); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	functions, _ := declare([]tool.Tool{{Spec: tool.Spec{Name: "a-b", Input: input}}, {Spec: tool.Spec{Name: "a_b", Input: input}}})
	if functions["external_a_b"] != "a-b" || functions["external_a_b_"] != "a_b" {
		t.Errorf("functions: %v", functions)
	}
}

func TestResultsOfAScript(t *testing.T) {
	spec.Covers(t, "JSM-5", "JSM-7")
	b := newBench(t, func(_ context.Context, _ tool.Request, in query) (tool.Result, error) {
		switch in.Name {
		case "json":
			return tool.Result{Text: "{\n  \"rows\": [1, 2, {\"title\": \"ä \\\"quoted\\\"\"}]\n}"}, nil
		case "failed":
			return tool.Result{}, fmt.Errorf("the forge answered 502")
		}
		return tool.Result{Text: "plain \"text\"\nof two lines"}, nil
	})
	b.is(`
		interface Row { title: string }
		enum Kind { Data = 'data' }
		const r = await external_forge_read({ name: 'json' });
		console.log('rows', r.data.rows.length, { kind: Kind.Data }, new TypeError('seen'), undefined);
		return (r.data.rows as Row[])[2].title satisfies string;
	`, `{"success":true,"result":"ä \"quoted\"","logs":["rows 3 {\"kind\":\"data\"} TypeError: seen undefined"]}`)
	b.is(`return [await external_forge_read({}), await external_forge_list(), await external_forge_read({ name: 'failed' })]`,
		`{"success":true,"result":[{"ok":true,"output":"plain \"text\"\nof two lines"},{"ok":true,"output":"plain \"text\"\nof two lines"},{"ok":false,"output":"the forge answered 502"}]}`)
	b.is(`return await external_forge_read({ name: 'not fitting' }).catch((e) => e.message)`, `{"success":true,"result":"The call was not made: input.name does not match ^[A-Za-z]*$."}`)
	b.is(`await external_forge_read({ page: 1 })`, `{"success":false,"error":{"name":"Error","message":"The call was not made: input.page is not a field of this tool."}}`)
	b.is(`console.error('before'); null.x`, `{"success":false,"logs":["before"],"error":{"name":"TypeError","message":"cannot read property 'x' of null"}}`)
	b.is("const a: number = 1;\nconst b = ;\nreturn a", `{"success":false,"error":{"name":"SyntaxError","message":"line 2, column 11: Unexpected \";\""}}`)
	b.is("if (true) {\nreturn 1", `{"success":false,"error":{"name":"SyntaxError","message":"line 2, column 2: Unexpected end of file"}}`)
	b.is(`throw undefined`, `{"success":false,"error":{"name":"Error","message":"undefined"}}`)
	b.is(`const a: any = {}; a.a = a; return a`, `{"success":false,"error":{"name":"TypeError","message":"the script's result cannot be written as JSON; return plain, flat data"}}`)
	b.is(`external_forge_read({})`, `{"success":true}`)
}

func TestAScriptCallsNothingButReads(t *testing.T) {
	spec.Covers(t, "JSM-2")
	b := newBench(t, says(`"read"`))
	b.is(`return ['forge_read', 'forge_list', 'forge_comment', 'web_fetch', 'update_steps', 'search_tools', 'execute_typescript'].map((name) => typeof globalThis['external_' + name])`,
		`{"success":true,"result":["function","function","undefined","undefined","undefined","undefined","undefined"]}`)
	b.is(`
		const std = await import('qjs:std');
		const out = [];
		const line = () => std.in.getline() || line();
		for (const tool of ['forge_comment', 'web_fetch', 'update_steps', 'execute_typescript', 'forge_read']) {
			std.out.puts(JSON.stringify({ id: 1, tool, input: { n: 1 } }) + '\n');
			std.out.flush();
			out.push(line() + ' ' + line());
		}
		return out.map((line) => line.replace(/ here now.*/, ''));
	`, `{"success":true,"result":["1 refused \"There is no tool named \\\"forge_comment\\\"","1 refused \"There is no tool named \\\"web_fetch\\\"","1 refused \"There is no tool named \\\"update_steps\\\"","1 refused \"There is no tool named \\\"execute_typescript\\\"","1 data \"read\""]}`)
	if n := b.made.Load(); n != 1 {
		t.Errorf("%d tools were called", n)
	}
}

func TestReadsOfAScriptAreCheckedLikeDirectCalls(t *testing.T) {
	spec.Covers(t, "JSM-4")
	var b *bench
	b = newBench(t, func(_ context.Context, _ tool.Request, in query) (tool.Result, error) {
		if b.latched.Load() < 2 {
			t.Errorf("the read runs before its conversation is marked as private")
		}
		if in.Name != "" {
			b.assign(in.Name, "")
		}
		return tool.Result{Text: `{"DB_PASSWORD":"synthetic-value"}`}, nil
	})
	b.is(`return [...(await external_forge_read({})).data.DB_PASSWORD].join('.')`, `{"success":true,"result":"[.r.e.d.a.c.t.e.d.]"}`)
	gone := `["{\"DB_PASSWORD\":\"[redacted]\"}","There is no tool named \"forge_read\" here now. Use another one, or go on without it."]}`
	for kind, id := range map[string]string{"forge": b.forge.ID, "codeMode": b.code.ID} {
		b.assign(kind, id)
		b.is(`const first = await external_forge_read({ name: '`+kind+`' }); return [JSON.stringify(first.data), await external_forge_read({}).catch((e) => e.message)]`,
			`{"success":true,"result":`+gone)
		b.assign(kind, id)
	}
}

func TestReadsRunAtTheSameTime(t *testing.T) {
	spec.Covers(t, "JSM-6", "JSM-17")
	var running, most atomic.Int32
	full, last := make(chan struct{}), make(chan struct{})
	b := newBench(t, func(ctx context.Context, _ tool.Request, in query) (tool.Result, error) {
		now := running.Add(1)
		defer running.Add(-1)
		for seen := most.Load(); now > seen && !most.CompareAndSwap(seen, now); seen = most.Load() {
		}
		wait := full
		switch {
		case in.Name == "first":
			wait = last
		case in.Name == "last":
			close(last)
			return tool.Result{Text: "1"}, nil
		case now == readsAtOnce:
			time.AfterFunc(200*time.Millisecond, func() { close(full) })
		}
		select {
		case <-wait:
			return tool.Result{Text: "1"}, nil
		case <-ctx.Done():
			return tool.Result{}, ctx.Err()
		case <-time.After(3 * time.Second):
			return tool.Result{}, errors.New("nothing else runs")
		}
	})
	b.is(`
		const all = await Promise.allSettled(Array.from({ length: 60 }, () => external_forge_read({})));
		const refused = all.filter((one) => one.status === 'rejected');
		return [refused.length, refused[0].reason.message];
	`, `{"success":true,"result":[10,"a script may make at most 50 read calls"]}`)
	if b.made.Load() != 50 || most.Load() != 16 {
		t.Errorf("%d reads were made, %d at the same time", b.made.Load(), most.Load())
	}
	b.is(`
		const order: string[] = [];
		await Promise.all([
			external_forge_read({ name: 'first' }).then(() => order.push('first')),
			external_forge_read({}).then(() => external_forge_read({})).then(() => external_forge_read({ name: 'last' })).then(() => order.push('last')),
		]);
		return order.length;
	`, `{"success":true,"result":2}`)
	b.is(`
		const first = external_forge_read({});
		const refused = external_forge_read({ name: 'not fitting' }).then((r) => r);
		await first;
		return await refused.catch(() => 'noticed late');
	`, `{"success":true,"result":"noticed late"}`)
}

func TestParallelReadsAskSlackOnce(t *testing.T) {
	spec.Covers(t, "JSM-4")
	b := newBench(t, says("1"))
	b.is(`return 0`, `{"success":true,"result":0}`)
	before := len(b.Slack.Calls("conversations.members"))
	b.Clock.Advance(2 * time.Minute)
	b.is(`await Promise.all(Array.from({ length: 16 }, () => external_forge_read({})))`, `{"success":true}`)
	if asked := len(b.Slack.Calls("conversations.members")) - before; asked != 1 {
		t.Errorf("Slack was asked %d times for the same person", asked)
	}
}

func TestAToolSeesThatAScriptCallsIt(t *testing.T) {
	spec.Covers(t, "JSM-10")
	b := newBench(t, func(_ context.Context, r tool.Request, _ query) (tool.Result, error) {
		if r.Script {
			return tool.Result{Text: "call me directly", Error: true}, nil
		}
		return tool.Result{Text: "approved"}, nil
	})
	b.is(`return (await external_forge_read({})).output`, `{"success":true,"result":"call me directly"}`)
	if result, err := b.call(t.Context(), "forge_read", map[string]int{}); err != nil || result.Text != "approved" {
		t.Errorf("a direct call gets %v (%v)", result, err)
	}
}

func TestAScriptAsksNobody(t *testing.T) {
	spec.Covers(t, "JSM-22")
	b := newBench(t, says("1"))
	b.is(`return [(await external_forge_export({ n: 1 })).data, await external_forge_export({ n: 100 }).catch((e) => e.message)]`,
		`{"success":true,"result":[1,"This tool has to ask a person first, which a script cannot wait for. Call it directly."]}`)
	if result, err := b.call(t.Context(), "forge_export", map[string]int{"n": 100}); err != nil || result.Ask == nil {
		t.Errorf("a direct call asks nobody: %v (%v)", result, err)
	}
}

func TestTheLogNamesNoContent(t *testing.T) {
	spec.Covers(t, "JSM-21")
	b := newBench(t, says(`"result-content"`))
	b.script(`console.log('log-content'); await external_forge_list({}); await external_forge_read({ name: 'input' }); await external_forge_read({ name: 'not fitting' }).catch(() => 0); throw Object.assign(new Error('error-content'), { name: 'name-content' })`)
	var line string
	for l := range strings.Lines(b.log.String()) {
		if strings.Contains(l, "script ended") {
			line = l
		}
		if strings.Contains(l, "content") {
			t.Errorf("the log holds content: %s", l)
		}
	}
	if !strings.Contains(line, `run=`+b.run+` outcome=Error calls=3 read="[forge-list forge_read]" ms=`) {
		t.Errorf("the log says %q", line)
	}
	b.script(`return 1`)
	b.script(`return new Uint8Array(80 << 20)`)
	if log := b.log.String(); !strings.Contains(log, " outcome=success calls=0") || !strings.Contains(log, " outcome=RangeError calls=0") {
		t.Errorf("the log does not say how a script ended: %s", log)
	}
}
