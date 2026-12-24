package run_test

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func sent(r llm.Request) string {
	var out []string
	for _, m := range r.Messages {
		for _, block := range m.Blocks {
			out = append(out, string(m.Role)+": "+block.Text+string(block.Native))
		}
	}
	return strings.Join(out, "\n")
}

func more(context.Context) (tool.Result, error) { return tool.Result{Text: "more"}, nil }

func searching(times int) func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
	return func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
		return tool.Offered{Searches: times}, nil
	}
}

func TestPausedReplyGoesOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-10")
	search := llm.Block{Kind: llm.Search, Route: "fake", Native: json.RawMessage(`{"type":"server_tool_use"}`)}
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n == 1 {
			return llm.Reply{Stop: llm.StopPause, Blocks: []llm.Block{{Kind: llm.Text, Text: "Looking"}, search}}, nil
		}
		return text("found")
	})
	b.part.Offer = searching(1)
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "found")
	requests := b.model.seen()
	if last := requests[1].Messages[len(requests[1].Messages)-1]; len(requests) != 2 || last.Role != llm.Assistant {
		t.Fatalf("%d requests, the second ends with %+v", len(requests), last)
	}
}

func TestLastStepIsAnnounced(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-11", "MDL-18")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n == 1 {
			return call("c1", "lookup", "{}")
		}
		return text("the answer")
	}, lookup(more))
	b.limits.Steps = 2
	e, _ := b.engine()
	s := b.ask(e, "go")
	b.answers(s, 1)
	b.follow(e, s, "and now?")
	b.answers(s, 2)
	note := "user: This is the last step of this run and no more tool calls are possible. Answer now with the bottom line from what you have found."
	seen := b.model.seen()
	if strings.Contains(sent(seen[0]), note) || !strings.HasSuffix(sent(seen[1]), note) || !seen[1].NoTools || strings.Contains(sent(seen[2]), note) {
		t.Fatalf("1: %s\n2: %s\n3: %s", sent(seen[0]), sent(seen[1]), sent(seen[2]))
	}
	who := seen[1].For
	if who.Purpose != "run" || len(who.Run) != 36 || who.Team != s.Team || who.Channel != s.Channel || who.Thread != s.Thread || who.User != s.User {
		t.Fatalf("the request is counted for %+v", who)
	}
}

func TestRefusedRequestIsLeftOutLater(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-24")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		switch n {
		case 1:
			return text("hello")
		case 2:
			return call("c1", "lookup", "{}")
		case 3:
			return llm.Reply{Stop: llm.StopRefuse, Blocks: []llm.Block{{Kind: llm.Text, Text: "HALF"}, {Kind: llm.Call, ID: "c2", Name: "lookup", Input: json.RawMessage("{}")}}}, nil
		}
		return text("fine")
	}, lookup(more))
	e, _ := b.engine()
	s := b.ask(e, "first")
	b.answers(s, 1)
	b.follow(e, s, "something bad")
	got := b.answers(s, 2)[1]
	contains(t, got, "The model declined to answer this.")
	if strings.Contains(got, "HALF") {
		t.Fatalf("a part of the refused reply was posted: %s", got)
	}
	b.follow(e, s, "something else")
	contains(t, b.answers(s, 3)[2], "fine")
	seen := b.model.seen()
	last := sent(seen[len(seen)-1])
	contains(t, last, "first", "hello", "something else")
	if len(seen) != 4 || strings.Contains(last, "something bad") || strings.Contains(last, "more") {
		t.Fatalf("%d requests, the last: %s", len(seen), last)
	}
}

func TestReplyOverTheOutputLimitIsTriedSmaller(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-25")
	cut := llm.Reply{Stop: llm.StopLength, Blocks: []llm.Block{{Kind: llm.Text, Text: "CUT"}, {Kind: llm.Call, ID: "c0", Name: "lookup", Input: json.RawMessage("{}")}}}
	advice := "Your last response hit the per-response output limit (32000 tokens incl. reasoning) and was discarded; nothing in it was executed."
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		switch n {
		case 1, 2, 4, 5:
			return cut, nil
		case 3:
			return call("c1", "lookup", "{}")
		}
		return text("in small steps")
	}, lookup(more))
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "in small steps")
	for i, r := range b.model.seen() {
		told := strings.Contains(sent(r), advice)
		if want := i == 1 || i == 2 || i == 4 || i == 5; told != want || strings.Contains(sent(r), "CUT") {
			t.Errorf("request %d: %s", i+1, sent(r))
		}
	}
	always := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n > 3 {
			return text("short")
		}
		return llm.Reply{Stop: llm.StopLength, Blocks: []llm.Block{{Kind: llm.Text, Text: "CUT"}}}, nil
	}, lookup(more))
	e, _ = always.engine()
	s := always.ask(e, "go")
	contains(t, always.answers(s, 1)[0], "My answer hit the model’s output limit")
	if n := len(always.model.seen()); n != 3 {
		t.Fatalf("%d requests, want 3", n)
	}
	always.follow(e, s, "shorter, please")
	contains(t, always.answers(s, 2)[1], "short")
	if later := sent(always.model.seen()[3]); strings.Contains(later, "CUT") || !strings.Contains(later, "shorter, please") {
		t.Fatalf("the request after a cut reply: %s", later)
	}
}

func TestRequestLargerThanTheBudgetIsSaid(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-15")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("read") })
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, strings.Repeat("a long log ", 20_000)), 1)[0], "This is more than I can read at once.")
	if n := len(b.model.seen()); n != 0 {
		t.Fatalf("%d requests", n)
	}
}

func TestHowToSearchIsTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-20")
	const told = "When web_search is available, call it alone, never in the same step as another tool. Before the next tool call, write down in a few sentences what you need from its results, with their URLs: web search and its page contents are gone once a tool has read internal data."
	for name, c := range map[string]struct {
		model    string
		searches int
		want     bool
	}{
		"with web search":           {"sonnet", 1, true},
		"without web search":        {"sonnet", 0, false},
		"a model that cannot do it": {"opus", 1, false},
	} {
		b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
			if n == 1 {
				return call("c1", "lookup", "{}")
			}
			return text("found")
		}, lookup(more))
		b.part.Offer = searching(c.searches)
		b.Must(rig.Choose(t.Context(), b.Settings, rig.Channel, func(choices *settings.Choices) { choices.Model = c.model }))
		e, _ := b.engine()
		b.answers(b.ask(e, "go"), 1)
		seen := b.model.seen()
		if len(seen) != 2 || (seen[0].Searches > 0) != c.want || seen[1].Searches != 0 {
			t.Fatalf("%s: %d requests, the first with %d searches", name, len(seen), seen[0].Searches)
		}
		for i, r := range seen {
			if slices.Contains(r.System, told) != c.want {
				t.Errorf("%s: the instructions of request %d: %q", name, i+1, r.System)
			}
		}
		if !slices.Equal(seen[0].System, seen[1].System) {
			t.Errorf("%s: private data changed the instructions", name)
		}
	}
}
