package llm_test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

var claudes = []string{"claude", "vertex"}

func parts(t *testing.T, r fakemodel.Request) (tools, system string) {
	t.Helper()
	var body map[string]json.RawMessage
	if err := json.Unmarshal(r.Raw, &body); err != nil {
		t.Fatal(err)
	}
	return string(body["tools"]), string(body["system"])
}

func finding(names ...string) string {
	raw, _ := json.Marshal(map[string]any{"results": []any{}, "loaded": names, "message": "Found and loaded."})
	return string(raw)
}

func searched(r *llm.Request, text string) {
	last := &r.Messages[len(r.Messages)-1]
	for i := range last.Blocks {
		last.Blocks[i].Text = text
	}
	r.Messages = tool.WithLoads(r.Messages)
}

func (b *bench) searching() llm.Request {
	b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		return fakemodel.Tool("search_tools", map[string]int{"query": len(r.Messages)})
	})
	return llm.Request{System: []string{"be brief"}, Tools: tools("search_tools", "always"), Findable: tools("read_a", "read_b", "read_c"), Messages: []llm.Message{said("1", "go")}}
}

func outcomes(r fakemodel.Request) []string {
	var out []string
	for i := range r.Messages {
		for _, b := range r.Blocks(i) {
			if b.Type == "tool_result" {
				out = append(out, string(b.Content))
			}
		}
	}
	return out
}

func thoughts(r fakemodel.Request) int { return count(string(r.Raw), "bound.") }

func TestAFoundToolChangesNothingInFront(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-38", "MDL-6")
	for _, key := range claudes {
		b := newBench(t, fourRoutes)
		r := b.searching()
		b.keep(&r, "1", b.send(key, r))
		tools, system := parts(t, b.last())
		if n := count(tools, `"defer_loading":true`); n != 3 || b.last().HasTool("read_a") || !b.last().HasTool("always") {
			t.Fatalf("%s: %d deferred tools at first: %s", key, n, tools)
		}
		for step, names := range [][]string{{"read_a"}, {"read_c", "read_b"}, {"read_a"}} {
			searched(&r, finding(names...))
			for _, name := range names {
				if !slices.ContainsFunc(r.Tools, func(d llm.ToolDef) bool { return d.Name == name }) {
					r.Tools = append(r.Tools, r.Findable[slices.IndexFunc(r.Findable, func(d llm.ToolDef) bool { return d.Name == name })])
				}
			}
			reply := b.send(key, r)
			nowTools, nowSystem := parts(t, b.last())
			if nowTools != tools || nowSystem != system {
				t.Errorf("%s: a found tool changed the request:\n%s\n%s", key, tools, nowTools)
			}
			if got := thoughts(b.last()); got != step+1 {
				t.Errorf("%s: %d thinking blocks sent after %d searches", key, got, step+1)
			}
			if !b.last().HasTool(names[0]) {
				t.Errorf("%s: %s cannot be called", key, names[0])
			}
			b.keep(&r, "1", reply)
		}
	}
}

func TestASearchReturnsReferencesAndNothingElse(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-39", "MDL-43", "TOL-3")
	for _, key := range claudes {
		b := newBench(t, fourRoutes)
		r := b.searching()
		b.fake.SetScript(func(fakemodel.Request) *fakemodel.Reply {
			reply := fakemodel.Tool("search_tools", map[string]string{"query": "one"})
			reply.Content = append(reply.Content, fakemodel.Tool("search_tools", map[string]string{"query": "two"}).Content...)
			return reply
		})
		b.keep(&r, "1", b.send(key, r))
		last := r.Messages[len(r.Messages)-1].Blocks
		nothing := `{"results":[],"message":"No tools found."}`
		last[0].Text, last[1].Text = finding("read_b", "read_a"), nothing
		r.Messages = tool.WithLoads(r.Messages)
		both, first := `[{"tool_name":"read_b","type":"tool_reference"},{"tool_name":"read_a","type":"tool_reference"}]`, `[{"tool_name":"read_a","type":"tool_reference"}]`
		quoted := func(text string) string { raw, _ := json.Marshal(text); return string(raw) }
		all := r.Findable
		for _, one := range []struct {
			what     string
			findable []llm.ToolDef
			want     string
		}{
			{"every tool is there", all, both},
			{"one is gone", tools("read_a"), first},
			{"both are gone", tools("read_c"), quoted(finding("read_b", "read_a"))},
			{"nothing can be found any more", nil, quoted(finding("read_b", "read_a"))},
			{"they are back", all, both},
		} {
			r.Findable = one.findable
			b.send(key, r)
			if got := outcomes(b.last()); !slices.Equal(got, []string{one.want, quoted(nothing)}) {
				t.Errorf("%s, %s: the results are %q", key, one.what, got)
			}
		}
	}
}

func TestALoadedToolWithoutReferenceIsDeclaredInFull(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-40", "TOL-7")
	for _, key := range claudes {
		b := newBench(t, fourRoutes)
		r := b.searching()
		b.keep(&r, "1", b.send(key, r))
		searched(&r, finding("read_a"))
		r.Tools = tools("search_tools", "always", "read_a", "read_b")
		reply := b.send(key, r)
		if got := b.last(); !got.HasTool("read_a") || !got.HasTool("read_b") || got.HasTool("read_c") {
			t.Fatalf("%s: of a found, a called and another tool the model has %s", key, got.Raw)
		}
		b.keep(&r, "1", reply)
		r.Messages = []llm.Message{said("1", "the start is left out"), r.Messages[3], r.Messages[4]}
		b.send(key, r)
		if got := b.last(); !got.HasTool("read_a") || count(string(got.Raw), "tool_reference") != 0 {
			t.Errorf("%s: without its search the found tool is lost: %s", key, got.Raw)
		}
	}
}

func TestAShortenedSearchKeepsItsTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-45")
	b := newBench(t, small)
	r := b.searching()
	b.keep(&r, "1", b.send("m", r))
	searched(&r, strings.Replace(finding("read_a"), "Found", strings.Repeat("Found ", 1_000), 1))
	r.Tools = tools("search_tools", "always", "read_a")
	b.keep(&r, "1", b.send("m", r))
	before, _ := parts(t, b.last())
	r.Messages[len(r.Messages)-1].Blocks[0].Text = strings.Repeat("abc", 8_000)
	b.send("m", r)
	after, _ := parts(t, b.last())
	if got := outcomes(b.last()); got[0] != `[{"tool_name":"read_a","type":"tool_reference"}]` || before != after {
		t.Errorf("after shortening the search is %s", got[0])
	}
}

func TestARefusedDeferralCostsNoAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-41", "MDL-44", "OPS-33")
	for _, key := range claudes {
		b := newBench(t, fourRoutes)
		r := b.searching()
		b.keep(&r, "1", b.send(key, r))
		searched(&r, finding("read_a"))
		r.Tools = tools("search_tools", "always", "read_a")
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if strings.Contains(string(r.Raw), "defer_loading") {
				return &fakemodel.Reply{Status: 400}
			}
			return fakemodel.Text("without")
		})
		before := len(b.fake.Requests())
		reply := b.send(key, r)
		if got := reply.Text(); got != "without" {
			t.Fatalf("%s: %s", key, got)
		}
		last := b.last()
		if n := len(b.fake.Requests()) - before; n != 3 || !last.HasTool("read_a") || last.HasTool("read_b") || !strings.Contains(outcomes(last)[0], "Found and loaded.") {
			t.Errorf("%s: %d requests, the last: %s", key, n, last.Raw)
		}
		r.Findable = nil
		if whole := b.send(key, r); reply.Sent.Tools != whole.Sent.Tools {
			t.Errorf("%s: the marks are those of a refused request", key)
		}
	}
	b := newBench(t, fourRoutes)
	r := b.searching()
	r.Findable = append(r.Findable, tools("read_a")...)
	if _, err := b.models.Send(b.Context(), b.models.Model("claude"), r); err != nil || len(b.fake.Violations()) != 1 || len(b.fake.Requests()) != 1 {
		t.Errorf("a wrong description nobody asked for: %v, refused: %v", err, b.fake.Violations())
	}
}

func TestARefusalThatNamesAToolKeepsTheReasoning(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-44")
	b := newBench(t, fourRoutes)
	r := b.searching()
	r.Findable = nil
	b.keep(&r, "1", b.send("claude", r))
	r.Findable = tools("read_a", "read_a")
	if _, err := b.models.Send(b.Context(), b.models.Model("claude"), r); err != nil || len(b.fake.Violations()) != 1 || thoughts(b.last()) != 1 {
		t.Errorf("%v, refused: %v, then sent: %s", err, b.fake.Violations(), b.last().Raw)
	}
}

func TestOnlyClaudeGetsDeferredTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-42")
	for _, key := range fourKeys {
		b := newBench(t, fourRoutes)
		r := b.searching()
		claude := slices.Contains(claudes, key)
		if !claude {
			b.keep(&r, "1", b.send(key, r))
			searched(&r, finding("read_a"))
			r.Tools = tools("search_tools", "always", "read_a")
		}
		with := r
		if claude {
			r.Findable = nil
		}
		b.send(key, with)
		one := string(b.last().Raw)
		without := r
		without.Findable = nil
		b.send(key, without)
		if other := string(b.last().Raw); (one == other) == claude || strings.Contains(other, "defer") || strings.Contains(other, "read_b") {
			t.Errorf("%s:\nwith tools to find %s\nwithout %s", key, one, other)
		}
	}
}

func TestClaudeBefore45GetsWhatIsLoaded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-46")
	for id, want := range map[string]bool{
		"claude-opus-4-1@20250805":   false,
		"claude-sonnet-4-20250514":   false,
		"claude-haiku-4-5-20251001":  true,
		"claude-sonnet-5-6":          true,
		"claude-5.5-opus":            true,
		"a-name-of-some-gateway-1-0": true,
	} {
		b := newBench(t, `[{"key":"m","route":"anthropic","model":"`+id+`"}]`)
		b.send("m", b.searching())
		if got := strings.Contains(string(b.last().Raw), "defer_loading"); got != want {
			t.Errorf("%s gets deferred tools: %t", id, got)
		}
	}
}

func TestStepsOfAnotherModelAndVersionGoOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-39", "MDL-5", "TOL-7")
	b := newBench(t, fourRoutes)
	r := b.searching()
	for i, key := range []string{"gpt", "claude", "gemini", "vertex", "claude"} {
		b.keep(&r, fmt.Sprint(i), b.send(key, r))
		searched(&r, finding("read_a"))
		r.Tools = tools("search_tools", "always", "read_a")
	}
	b.send("claude", r)
	if got := b.last(); !got.HasTool("read_a") || count(string(got.Raw), "tool_reference") != 5 {
		t.Errorf("the searches of the other models: %s", got.Raw)
	}
}

func TestAMarkIsWorthNothingElsewhere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-35")
	const inside = "LUMI_TEST_MARK"
	b := newBench(t, fourRoutes)
	here := b.send("claude", b.searching()).Sent.System
	if os.Getenv(inside) != "" {
		fmt.Println("mark " + here)
		return
	}
	child := exec.Command(os.Args[0], "-test.run=^TestAMarkIsWorthNothingElsewhere$")
	child.Env = append(os.Environ(), inside+"=1")
	out, err := child.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "mark ") {
		t.Fatalf("%v: %s", err, out)
	}
	if strings.Contains(string(out), here) {
		t.Errorf("another process marks the same instructions with %s too", here)
	}
}

func TestTheLogTellsWhoLostTheCache(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-33", "OPS-34")
	for _, key := range claudes {
		b := newBench(t, fourRoutes)
		r := b.searching()
		first := b.send(key, r)
		b.keep(&r, "1", first)
		searched(&r, finding("read_a"))
		second := b.send(key, r)
		if !second.Sent.Known() || !second.Sent.Extends(first.Sent) || first.Sent.Extends(second.Sent) {
			t.Errorf("%s: a search breaks the beginning: %+v %+v", key, first.Sent, second.Sent)
		}
		b.keep(&r, "1", second)
		equal := b.send(key, r).Sent
		for what, change := range map[string]func(r *llm.Request){
			"tools":    func(r *llm.Request) { r.Tools = tools("search_tools", "always", "read_c") },
			"system":   func(r *llm.Request) { r.System = []string{"be kind"} },
			"choice":   func(r *llm.Request) { r.NoTools = true },
			"effort":   func(r *llm.Request) { r.Effort = "low" },
			"messages": func(r *llm.Request) { r.Messages = append([]llm.Message{said("1", "stop")}, r.Messages[1:]...) },
			"found":    func(r *llm.Request) { r.Findable = r.Findable[1:] },
			"nothing":  func(*llm.Request) {},
		} {
			now := r
			change(&now)
			sent := b.send(key, now).Sent
			if same := sent.Extends(second.Sent); same != (what == "nothing") {
				t.Errorf("%s: after a change of %s the beginning is the same: %t", key, what, same)
			}
			if (sent.Tools == second.Sent.Tools) == (what == "tools") {
				t.Errorf("%s: after a change of %s the tools are marked %s, before %s", key, what, sent.Tools, second.Sent.Tools)
			}
			if (sent.System == second.Sent.System) == (what == "system") {
				t.Errorf("%s: after a change of %s the instructions are marked %s, before %s", key, what, sent.System, second.Sent.System)
			}
			if want := map[bool]string{true: "none", false: "auto"}[what == "choice"]; sent.Choice != want {
				t.Errorf("%s: tool_choice is %q", key, sent.Choice)
			}
			if (sent.Messages() == equal.Messages()) != (what == "choice" || what == "nothing") {
				t.Errorf("%s: after a change of %s the messages are marked %s, before %s", key, what, sent.Messages(), equal.Messages())
			}
			if len(sent.Tools) != 12 || len(sent.System) != 12 || len(sent.Messages()) != 12 {
				t.Errorf("marks of %q, %q and %q", sent.Tools, sent.System, sent.Messages())
			}
		}
	}
	b := newBench(t, fourRoutes)
	for _, key := range []string{"gpt", "gemini"} {
		if b.send(key, b.searching()).Sent.Known() {
			t.Errorf("%s has marks", key)
		}
	}
}
