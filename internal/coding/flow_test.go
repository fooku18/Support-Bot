//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/assembly"
	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/coding/follow"
	"lumi/internal/decide"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type asked struct {
	model string
	llm.Request
	last string
	step int
}

type move struct {
	tool string
	in   object
	text string
	also []move
}

func says(text string) move { return move{text: text} }

type flow struct {
	*bench
	mu     sync.Mutex
	script func(q asked) move
	seen   []asked
	halt   func()

	planFirst bool
	more      []tool.Tool

	follower *follow.Follower
	engine   *run.Engine
	works    *works
}

type works struct {
	svc    *coding.Service
	ending sync.Mutex
	mu     sync.Mutex
	runs   map[string]bool
}

func (w *works) set(r run.Run, on bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.runs[r.ID] = on
}

func (w *works) none() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return !slices.Contains(slices.Collect(maps.Values(w.runs)), true)
}

func (w *works) working(_ context.Context, r run.Run) { w.set(r, true) }

func (w *works) ended(ctx context.Context, r run.Run) {
	w.ending.Lock()
	w.svc.Ended(ctx, r)
	w.svc.Wait()
	w.ending.Unlock()
	w.set(r, false)
}

const amongPeople = "Between us: "

func (f *flow) Send(_ context.Context, m llm.Model, r llm.Request) (llm.Reply, error) {
	if r.For.Purpose == decide.Purpose {
		verdict := `{"verdict":"reply"}`
		if strings.Contains(llm.JoinText(r.Messages[len(r.Messages)-1].Blocks), amongPeople) {
			verdict = `{"verdict":"silent"}`
		}
		return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: verdict}}, Stop: llm.StopEnd}, nil
	}
	q := asked{model: m.Key, Request: r}
	for _, one := range r.Messages {
		if one.Role == llm.Assistant && one.Run == r.For.Run {
			q.step++
		}
	}
	blocks := r.Messages[len(r.Messages)-1].Blocks
	q.last = blocks[len(blocks)-1].Text
	f.mu.Lock()
	f.seen = append(f.seen, q)
	script, planFirst := f.script, f.planFirst
	f.mu.Unlock()
	do := script(q)
	if do.tool == "" {
		return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: do.text}}, Stop: llm.StopEnd}, nil
	}
	var calls []llm.Block
	for _, one := range append([]move{do}, do.also...) {
		raw, err := json.Marshal(one.in)
		if err != nil {
			return llm.Reply{}, err
		}
		if one.in == nil {
			raw = []byte("{}")
		}
		if planFirst && one.tool == "propose_plan" {
			raw = append([]byte(`{"showFirst":true,`), raw[1:]...)
		}
		calls = append(calls, llm.Block{Kind: llm.Call, ID: "toolu", Name: one.tool, Input: raw})
	}
	return llm.Reply{Blocks: calls, Stop: llm.StopCalls}, nil
}

func newFlow(t *testing.T, script func(q asked) move) *flow {
	t.Helper()
	b := newBench(t)
	b.free = false
	b.exec("delete from conversations")
	return flowOn(b, script)
}

func newPlanFirst(t *testing.T, script func(q asked) move) *flow {
	t.Helper()
	f := newFlow(t, script)
	f.planFirst = true
	return f
}

func flowOn(b *bench, script func(q asked) move) *flow {
	f := &flow{bench: b, script: script}
	b.project("group/app", map[string]string{"a.txt": "one\n", "price.go": "func Price() {}\n", "cart.go": "Price()\n"})
	f.serve()
	return f
}

func (f *flow) says(script func(q asked) move) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.script = script
}

func (f *flow) requests() []asked {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.seen)
}

func (f *flow) serve() {
	f.T.Helper()
	if f.halt != nil {
		f.halt()
	}
	f.down()
	models := models(f.bench, f)
	f.halt = house.Open(f.Rig, func(ctx context.Context) assembly.Config {
		f.startIn(ctx)
		f.works = &works{svc: f.svc, runs: map[string]bool{}}
		work, board := f.svc.Part(), f.board.Part()
		work.Working, work.Ended = f.works.working, f.works.ended
		board.Offer = func(_ context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
			if r.Apart() {
				return tool.Offered{}, nil
			}
			return tool.Offered{Tools: []tool.Tool{f.board.Tool()}}, nil
		}
		others := run.Part{Offer: func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
			return tool.Offered{Tools: f.more}, nil
		}}
		return assembly.Config{Limits: run.WithSandbox, Parts: []run.Part{board, work, others}, Board: f.board, Work: f.svc, Bot: bot.Config{Models: models}}
	}, func(all *assembly.Assembly) { f.follower, f.engine = all.Follower, all.Engine })
}

func (f *flow) unhelpful(user string, answer fakeslack.Message) fakeslack.Ephemeral {
	f.T.Helper()
	forms, notes := len(f.Slack.Views()), len(f.Slack.Ephemerals(user))
	f.Press(user, answer, "Not helpful")
	rig.Eventually(f.T, "the form", func() bool { return len(f.Slack.Views()) > forms })
	form := f.Slack.Views()[forms]
	f.Slack.Submit(user, form.View, form.State().Pick("reason", settings.Reasons[0].Key))(10 * time.Second)
	rig.Eventually(f.T, "the thanks", func() bool { return len(f.Slack.Ephemerals(user)) > notes })
	return f.Slack.Ephemerals(user)[notes]
}

func (f *flow) waits(thread string) {
	f.T.Helper()
	rig.Eventually(f.T, "a question that waits", func() bool { return f.count("runs where state = 'waiting' and thread_ts = $1", thread) == 1 })
}

func (f *flow) quiet(thread string) {
	f.T.Helper()
	rig.Eventually(f.T, "the end of all runs", func() bool {
		return f.count("slack_events where handled_at is null") == 0 && f.count("runs where state not in ('done', 'waiting') and thread_ts = $1", thread) == 0 && f.works.none()
	})
}

func (f *flow) count(what string, args ...any) int {
	f.T.Helper()
	return f.Count("select count(*) from "+what, args...)
}

func (q asked) names() string {
	var out []string
	for _, t := range q.Tools {
		out = append(out, t.Name)
	}
	slices.Sort(out)
	return " " + strings.Join(out, " ") + " "
}

func (q asked) has(name string) bool { return strings.Contains(q.names(), " "+name+" ") }

func (q asked) system() string { return strings.Join(q.System, "\n") }

func (q asked) all() string {
	var out []string
	for _, m := range q.Messages {
		for _, b := range m.Blocks {
			out = append(out, b.Text+string(b.Input))
		}
	}
	return strings.Join(out, "\n")
}

func proposal(edit func(p object)) object {
	p := object{
		"goal":       "Show prices with two decimals.",
		"acceptance": object{"case": "The cart shows 1.50", "fixture": "a cart with one item", "expected": "two decimals"},
		"changes": []object{{"file": "app/price.go", "what": "Price rounds to cents", "symbols": []object{
			{"name": "Price", "new": false, "search": "Price()", "callers": []object{{"path": "app/cart.go", "needsChange": false, "why": "shows what it gets"}}},
		}}},
		"checks":      []object{{"cwd": "app", "command": "true"}},
		"assumptions": []string{"round half up"},
	}
	if edit != nil {
		edit(p)
	}
	return object{"plan": p}
}

func proposes(reply string, edit func(p object)) move {
	in := proposal(edit)
	in["reply"] = reply
	return move{tool: "propose_plan", in: in}
}

func keeps(reply string) move {
	return move{tool: "propose_plan", in: object{"plan": "unchanged", "reply": reply}}
}

func planner(work func(q asked) move) func(q asked) move {
	return func(q asked) move {
		switch {
		case q.has("write_file"):
			return work(q)
		case !q.has("propose_plan"):
			return says("cannot plan")
		case q.step == 0:
			return move{tool: "clone_repository", in: object{"project": "group/app"}}
		case strings.Contains(q.last, "The user did not confirm the plan"), strings.Contains(q.last, "The plan is not confirmed"):
			return proposes("It rounds half up.", nil)
		case q.step == 1:
			return move{tool: "propose_plan", in: proposal(nil)}
		}
		return says("not planned: " + q.last)
	}
}

func written(q asked) move {
	if strings.HasPrefix(q.last, "Wrote ") {
		return says("changed")
	}
	return move{tool: "write_file", in: object{"path": "app/price.go", "content": fmt.Sprintf("changed at step %d\n", q.step)}}
}
