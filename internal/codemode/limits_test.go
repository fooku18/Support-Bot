package codemode

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"runtime/metrics"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const unhurried = 5 * time.Minute

func alone(t *testing.T, limit time.Duration, program string, read read) *outcome {
	t.Helper()
	if read == nil {
		read = func(context.Context, string, string, json.RawMessage) (tool.Result, error) {
			return tool.Result{Text: "1"}, nil
		}
	}
	out, err := run(t.Context(), limit, program, map[string]string{"external_read": "read"}, read)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func (o *outcome) wrong() problem {
	if o.Error == nil {
		return problem{}
	}
	return *o.Error
}

func TestTheInterpreterIsTheReleasedOne(t *testing.T) {
	t.Parallel()
	origin, err := os.ReadFile("quickjs/ORIGIN")
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(quickjs)
	if !strings.Contains(string(origin), "\nsha256: "+hex.EncodeToString(sum[:])+"\n") {
		t.Errorf("the module has the checksum %x, which quickjs/ORIGIN does not name", sum)
	}
}

func TestAScriptSeesTheDateAndNothingElse(t *testing.T) {
	spec.Covers(t, "JSM-8", "JSM-9")
	t.Setenv("LEAKED", "environment")
	b := newBench(t, says("1"))
	var out struct {
		Result struct {
			Now    string
			Offset int
		}
	}
	if err := json.Unmarshal([]byte(b.script(`return { now: new Date().toISOString(), offset: new Date().getTimezoneOffset() }`)), &out); err != nil {
		t.Fatal(err)
	}
	if now, err := time.Parse(time.RFC3339, out.Result.Now); err != nil || time.Since(now).Abs() > time.Minute || out.Result.Offset != 0 {
		t.Errorf("the script sees %+v", out.Result)
	}
	b.is(`return ['require', 'process', 'fetch', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'setInterval', 'std', 'os', 'bjson', 'print', 'scriptArgs', 'execArgv', 'navigator', 'gc', 'waiting', 'main'].filter((name) => name in globalThis)`,
		`{"success":true,"result":[]}`)
	b.is(`return (await Promise.allSettled(['node:fs', 'fs', './x.js', 'https://example.com/x.js'].map((name) => import(name)))).map((one) => one.status)`,
		`{"success":true,"result":["rejected","rejected","rejected","rejected"]}`)
	b.is(`
		const std = await import('qjs:std');
		const os = await import('qjs:os');
		const attempts = [
			() => std.open('/etc/passwd', 'r'), () => std.open('left', 'w'), () => std.loadFile('/proc/self/environ'), () => std.getenv('LEAKED'), () => Object.keys(std.getenviron()).length,
			() => os.open('/etc/passwd', os.O_RDONLY) < 0, () => os.readdir('/')[0].length, () => os.exec(['ls']), () => std.popen('ls', 'r'), () => new os.Worker('./x.js'),
		];
		return attempts.map((attempt) => { try { return attempt() ?? null } catch { return 'impossible' } });
	`, `{"success":true,"result":[null,null,null,null,0,true,0,"impossible","impossible","impossible"]}`)
	b.is(`const os = await import('qjs:os'); await new Promise((done) => os.setTimeout(done, 1)); return 1`,
		`{"success":false,"error":{"name":"Error","message":"the script waits for something that never happens; only the external_* functions can be waited for"}}`)
	for range scriptsAtOnce + 1 {
		b.is(`const seen = [globalThis.left, Object.prototype.left].filter(Boolean); globalThis.left = Object.prototype.left = 'something'; const big = Array.from({ length: 1000 }, (_, i) => 'left ' + i); return [seen.length, big.length]`,
			`{"success":true,"result":[0,1000]}`)
	}
}

func TestACanceledRunStopsItsScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-11")
	for what, program := range map[string]string{"a loop": `await external_forge_read({}); while (true) {}`, "a read": `await external_forge_read({ n: 1 })`, "the types": strings.Repeat("a?(b):c=>", 40) + "d"} {
		reached, ended := make(chan bool, 1), make(chan error, 1)
		b := newBench(t, func(ctx context.Context, _ tool.Request, in query) (tool.Result, error) {
			reached <- true
			if in.N == 1 {
				<-ctx.Done()
			}
			return tool.Result{Text: "1"}, ctx.Err()
		})
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			_, err := b.call(ctx, "execute_typescript", map[string]string{"code": program})
			ended <- err
		}()
		if what != "the types" {
			<-reached
		}
		time.Sleep(300 * time.Millisecond)
		cancel()
		select {
		case err := <-ended:
			if !errors.Is(err, context.Canceled) {
				t.Errorf("%s: the script ended with %v", what, err)
			}
		case <-time.After(patience.For(10 * time.Second)):
			t.Errorf("%s goes on after the run was canceled", what)
		}
	}
}

func TestLostAccessStopsTheScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-12")
	var b *bench
	b = newBench(t, func(context.Context, tool.Request, query) (tool.Result, error) {
		b.Must(b.Settings.TurnOff(context.Background(), "test", b.subject.Team, b.subject.Channel))
		return tool.Result{Text: "1"}, nil
	})
	text := b.script(`await external_forge_read({}); await external_forge_read({}).catch(() => 0); while (true) await external_forge_read({}).catch(() => 0)`)
	if b.made.Load() != 1 || text != "access refused: channel_not_enabled" {
		t.Errorf("after %d reads the script ended with %s", b.made.Load(), text)
	}
	if _, err := b.dispatch.Call(t.Context(), nil, "forge_read", tool.Request{Subject: b.subject}); !access.IsDenied(err) {
		t.Errorf("the run could go on: %v", err)
	}
}

func TestAScriptWorksWhileAReadIsSlow(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-6")
	last := make(chan struct{})
	got := alone(t, unhurried, `
		const slow = external_read('slow');
		await external_read('quick');
		for (let i = 0; i < 2000; i++) await (async () => i)();
		await external_read('last');
		return (await slow).output;
	`, func(ctx context.Context, _, _ string, input json.RawMessage) (tool.Result, error) {
		switch string(input) {
		case `"last"`:
			close(last)
		case `"slow"`:
			select {
			case <-last:
			case <-time.After(patience.For(10 * time.Second)):
				return tool.Result{Text: "the script did nothing meanwhile"}, nil
			}
		}
		return tool.Result{Text: "read"}, nil
	})
	if string(got.Result) != `"read"` {
		t.Errorf("the slow read ended with %s", got.Result)
	}
}

func TestLogsOfAStoppedScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-7")
	for program, want := range map[string]string{
		`while (true) {}`: "TimeoutError",
		`const held = []; for (;;) held.push(new Uint8Array(1 << 20))`: "RangeError",
		`await new Promise(() => {})`:                                  "Error",
	} {
		limit := unhurried
		if want == "TimeoutError" {
			limit = 5 * time.Second
		}
		got := alone(t, limit, `console.log('page', 1); console.log('page 2'); `+program, nil)
		if logs := strings.Join(got.Logs, "|"); got.wrong().Name != want || logs != "page 1|page 2" {
			t.Errorf("%s ended with %+v and the logs %q", program, got.wrong(), logs)
		}
	}
}

func TestResultsDoNotPileUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-17")
	var made atomic.Int32
	alone(t, unhurried, `for (let i = 0; i < 50; i++) external_read({}); const end = Date.now() + 1000; while (Date.now() < end) {}`, func(context.Context, string, string, json.RawMessage) (tool.Result, error) {
		made.Add(1)
		return tool.Result{Text: "1"}, nil
	})
	if n := made.Load(); n != readsAtOnce {
		t.Errorf("%d results wait for a script that takes none", n)
	}
}

func TestACallCannotBeForged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-14")
	calls := make(chan string, 3)
	alone(t, unhurried, `
		const std = await import('qjs:std');
		for (let i = 0; i < 2; i++) std.out.puts('{"id":1,"tool":"read"}\n');
		std.out.flush();
		for (let lines = 0; lines < 4;) if (std.in.getline()) lines++;
		await external_read({});
	`, func(_ context.Context, call, _ string, _ json.RawMessage) (tool.Result, error) {
		calls <- call
		return tool.Result{Text: "1"}, nil
	})
	close(calls)
	seen := map[string]bool{}
	for call := range calls {
		seen[call] = true
	}
	if len(seen) != 3 {
		t.Errorf("three calls have the names %v", seen)
	}
}

func TestAFloodOfOutputIsStopped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-11", "JSM-14")
	began := time.Now()
	got := alone(t, 2*time.Second, `const os = await import('qjs:os'); const lines = new Uint8Array(32 << 20).fill(10); for (;;) os.write(1, lines.buffer, 0, lines.length)`, nil)
	if took := time.Since(began); took > patience.For(20*time.Second) || got.wrong().Name != "TimeoutError" {
		t.Errorf("a flood with 2 seconds ended after %s with %+v", took, got.wrong())
	}
}

func TestAScriptThatWaitsForNothingEnds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-13")
	for program, want := range map[string]string{
		`await new Promise(() => {})`: "the script waits for something that never happens; only the external_* functions can be waited for",
		`external_read({}).then(() => { throw new Error('lost') }); await new Promise(() => {})`: "the script ended without a result (Possibly unhandled promise rejection: Error: lost); return plain, flat data",
	} {
		if got := alone(t, unhurried, program, nil).wrong(); got.Message != want {
			t.Errorf("%s ended with %+v", program, got)
		}
	}
}

func TestTimeLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-15")
	var left time.Duration
	b := newBench(t, func(ctx context.Context, _ tool.Request, _ query) (tool.Result, error) {
		deadline, _ := ctx.Deadline()
		left = time.Until(deadline)
		return tool.Result{Text: "1"}, nil
	})
	b.box.Kinds[0] = Integration(b.Log)
	b.is(`await external_forge_read({})`, `{"success":true}`)
	if longest != 15*time.Second || left > longest || left <= 0 {
		t.Errorf("a read right at the start may take %s", left)
	}
	want := problem{"TimeoutError", "Code Mode execution timed out after 2000ms"}
	waits := func(ctx context.Context, _, _ string, _ json.RawMessage) (tool.Result, error) {
		<-ctx.Done()
		return tool.Result{}, ctx.Err()
	}
	for _, program := range []string{`while (true) {}`, `await external_read({})`} {
		if got := alone(t, 2*time.Second, program, waits).wrong(); got != want {
			t.Errorf("%s ended with %+v", program, got)
		}
	}
}

func TestMemoryLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-16")
	if got := string(alone(t, unhurried, `return new Uint8Array(32 << 20).length`, nil).Result); got != "33554432" {
		t.Errorf("32 MiB do not fit: %s", got)
	}
	want := problem{"RangeError", "the script needs more than 64 MiB of memory; keep only the data you need"}
	for _, program := range []string{
		`return new Uint8Array(80 << 20).length`,
		`const held = []; for (;;) held.push(new Uint8Array(1 << 20))`,
		`const rows = []; for (;;) rows.push({ i: rows.length })`,
		`let deep = []; for (;;) deep = [deep]`,
	} {
		if got := alone(t, unhurried, program, nil).wrong(); got != want {
			t.Fatalf("%s ended with %+v", program, got)
		}
	}
}

func TestOutputLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-18")
	b := newBench(t, says("1"))
	if got := b.script(`return 'x'.repeat(47_900)`); len(got) < 47_900 || !strings.HasPrefix(got, `{"success":true`) {
		t.Errorf("47,900 bytes became %d", len(got))
	}
	for _, program := range []string{`return 'x'.repeat(48_000)`, `return 'ä'.repeat(24_000)`, `for (let i = 0; i < 1e3; i++) console.log('x'.repeat(1_000)); return 1`, `throw new Error('x'.repeat(60_000))`} {
		b.is(program, `{"success":false,"error":{"name":"OutputLimitError","message":"the script's result and logs exceed 48000 bytes; return only the data needed"}}`)
	}
}

func TestReadsMayBeLarge(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-19")
	b := newBench(t, func(_ context.Context, _ tool.Request, in query) (tool.Result, error) {
		return tool.Result{Text: "[1" + strings.Repeat(",1", in.N) + "]"}, nil
	})
	b.is(`return [(await external_forge_read({ n: 262142 })).data.length, await external_forge_read({ n: 262143 }).catch((e) => e.message)]`,
		`{"success":true,"result":[262143,"a read result may hold at most 524288 bytes; read less"]}`)
	b.is(`return await external_forge_read({ name: 'x'.repeat(100_000) }).catch((e) => e.message)`,
		`{"success":true,"result":"the arguments of one call must be JSON of at most 100000 characters"}`)
}

func TestScriptsAtTheSameTime(t *testing.T) {
	spec.Covers(t, "JSM-20")
	var inside atomic.Int32
	release := make(chan struct{})
	b := newBench(t, func(ctx context.Context, _ tool.Request, _ query) (tool.Result, error) {
		inside.Add(1)
		select {
		case <-release:
		case <-ctx.Done():
		}
		return tool.Result{Text: "1"}, ctx.Err()
	})
	var all sync.WaitGroup
	for range 6 {
		all.Go(func() { b.is(`return (await external_forge_read({})).data`, `{"success":true,"result":1}`) })
	}
	rig.Eventually(t, "four scripts", func() bool { return inside.Load() >= 4 })
	time.Sleep(time.Second)
	if n := inside.Load(); n != 4 {
		t.Errorf("%d scripts run at the same time", n)
	}
	close(release)
	all.Wait()
}

func longestStop() time.Duration {
	sample := []metrics.Sample{{Name: "/sched/pauses/stopping/gc:seconds"}}
	metrics.Read(sample)
	stops, longest := sample[0].Value.Float64Histogram(), 0.0
	for i, count := range stops.Counts {
		if count > 0 {
			longest = stops.Buckets[i]
		}
	}
	return time.Duration(longest * float64(time.Second))
}

func TestHostileScriptsAreContained(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-14")
	const tolerable = 3 * time.Second
	timeout, endless, syntax := "timed out", "broke the connection", "grows too large when it is read"
	doubled := "enum A { a0 = 'xxxxxxxxxxxxxxxx'"
	for i := range 30 {
		doubled += fmt.Sprintf(", a%d = a%d + a%d", i+1, i, i)
	}
	hostile := map[string]string{
		`while (true) {}`:  timeout,
		`for (;;) await 0`: timeout,
		`return /^(a+)+$/.test('a'.repeat(60) + 'b')`:                                                           timeout,
		`for (;;) { try { await external_read({}) } catch {} }`:                                                 timeout,
		`const std = await import('qjs:std'); for (;;) std.err.puts('x'.repeat(10_000))`:                        timeout,
		`const std = await import('qjs:std'); for (;;) std.out.puts('{"id":1,"tool":"read"}\n')`:                timeout,
		`const std = await import('qjs:std'); for (;;) std.out.puts('x'.repeat(10_000))`:                        endless,
		`const os = await import('qjs:os'); for (;;) os.sleep(1e9)`:                                             timeout,
		`let s = 'x'; for (;;) s += s`:                                                                          "string too long",
		`return 'x'.repeat(2 ** 31)`:                                                                            "string too long",
		`const down = (n: number): number => down(n + 1) + 1; return down(0)`:                                   "Maximum call stack size exceeded",
		`return JSON.parse('['.repeat(1e6))`:                                                                    "Maximum call stack size exceeded",
		`Object.defineProperty(globalThis, 'then', { get() { throw 1 } }); throw { get message() { throw 1 } }`: "cannot be shown",
		`Promise.prototype.then = null; Object.prototype.toJSON = () => 7; Object.prototype.then = (r) => r(1); JSON.stringify = Map = null; Array.prototype.join = () => '\n'; return external_read({})`: "without a result",
		`const std = await import('qjs:std'); std.exit(3)`:                                                                  "exit_code(3)",
		`const std = await import('qjs:std'); std.out.puts('{"done":{"success":3}}\n{"done":[]}\nnull\n[]\n'); std.exit(0)`: "without a result",
		"}\nwhile (true) {}\n{":                           timeout,
		strings.Repeat("(", 200_000):                      syntax,
		"return " + strings.Repeat("a=>", 200_000):        syntax,
		"return " + strings.Repeat("a?(b):c=>", 40) + "d": syntax,
		"type X = " + strings.Repeat("infer A extends (", 40) + "string" + strings.Repeat(") ? 1 : 2", 40): syntax,
		doubled + " }\nreturn A.a1.length": syntax,
		"const enum A { a = '" + strings.Repeat("x", 40_000) + "' }\nreturn [" + strings.Repeat("A.a,", 50) + "].length": syntax,
	}
	watch, stop := context.WithCancel(t.Context())
	var watching, all sync.WaitGroup
	watching.Go(func() {
		for watch.Err() == nil {
			runtime.GC()
			time.Sleep(20 * time.Millisecond)
		}
	})
	for program, want := range hostile {
		all.Go(func() {
			limit := unhurried
			switch want {
			case timeout:
				limit = 2 * tolerable
			case endless:
				limit = longest
			}
			got := alone(t, limit, program, nil).wrong()
			if !strings.Contains(got.Message, want) || len(got.Message) > 3000 {
				t.Errorf("%.120s\n ended with %.300s: %.300s\n want %s", program, got.Name, got.Message, want)
			}
		})
	}
	all.Wait()
	stop()
	watching.Wait()
	if waited := longestStop(); waited > tolerable {
		t.Errorf("a script held up the whole process for %s", waited)
	}
	if got := string(alone(t, unhurried, `return (await external_read({})).data`, nil).Result); got != "1" {
		t.Errorf("the next script returns %s", got)
	}
	if most := mostOfAChild(); most > 1<<30 {
		t.Errorf("removing the types took %d MiB", most>>20)
	}
}

func TestACrashInAReadEndsOnlyTheScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-14")
	_, err := run(t.Context(), unhurried, `await external_read({})`, map[string]string{"external_read": "read"}, func(context.Context, string, string, json.RawMessage) (tool.Result, error) { panic("nil map") })
	if err == nil || err.Error() != "a read of the script crashed: nil map" {
		t.Errorf("the script ended with %v", err)
	}
}

func TestANoteOnCodeModeReachesTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-3")
	b := newBench(t, says("1"))
	note := "Use it for reports."
	_, err := b.Settings.SaveConnection(t.Context(), "test", b.subject.Team, b.code.ID, settings.Kind{Name: "codeMode", Title: "Code Mode"}, settings.Edit{Note: &note})
	b.Must(err)
	offered := b.offer("execute_typescript")
	if !strings.HasSuffix(offered.Tools[2].Description, "Workspace admin note: "+note) || !strings.HasSuffix(offered.Tools[2].Short, "arithmetic.\n\nWorkspace admin note: "+note) {
		t.Errorf("the note is missing: %s", offered.Tools[2].Short)
	}
}

func TestAScriptIsNotBlamedForAKill(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-26")
	for script, blamed := range map[string]bool{
		"kill -9 $$": false,
		"echo 'FATAL: unexpected memory mapping' >&2; exit 66":            false,
		"echo 'fatal error: runtime: cannot allocate memory' >&2; exit 2": true,
		"exit 4": true,
	} {
		_, err := exec.Command("sh", "-c", script).Output()
		ended, ok := errors.AsType[*exec.ExitError](err)
		if !ok {
			t.Fatal(err)
		}
		why := whyItEnded(ended)
		if _, itsFault := errors.AsType[*problem](why); itsFault != blamed || !blamed && !strings.Contains(why.Error(), "this is not its fault") {
			t.Errorf("%s: %v", script, why)
		}
	}
}
