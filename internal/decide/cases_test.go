package decide

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/llm"
	"lumi/internal/spec"
)

type busy struct {
	sync.Mutex
	now, most, all int
}

func (b *busy) Send(context.Context, llm.Model, llm.Request) (llm.Reply, error) {
	b.count(1)
	time.Sleep(time.Second)
	b.count(-1)
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: `{"verdict":"reply"}`}}, Stop: llm.StopEnd}, nil
}

func (b *busy) count(n int) {
	b.Lock()
	defer b.Unlock()
	b.now += n
	b.most, b.all = max(b.most, b.now), b.all+max(n, 0)
}

func TestAtMostEightCallsAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67")
	synctest.Test(t, func(t *testing.T) {
		b := &busy{}
		models, err := llm.NewCatalog(`[{"key":"opus","route":"anthropic","model":"m"}]`, "opus", map[string]llm.Provider{"anthropic": b}, nil)
		if err != nil {
			t.Fatal(err)
		}
		set, err := ReadCases(strings.NewReader(`{"cases": {"alert": [{"name": "a", "channel": "alerts", "text": "x", "expected": "reply"}, {"name": "b", "channel": "alerts", "text": "y", "expected": "silent"}]}}`))
		if err != nil {
			t.Fatal(err)
		}
		results := set.Try(t.Context(), &Decider{Models: models}, 10)
		if b.most != 8 || b.all != 20 || results[0].Right != 10 || results[1].Wrong != 10 {
			t.Errorf("%d calls, %d at once, results %+v", b.all, b.most, results)
		}
	})
}

func TestNoCallStartsOnceTheContextEnded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67")
	synctest.Test(t, func(t *testing.T) {
		b := &busy{}
		models, err := llm.NewCatalog(`[{"key":"opus","route":"anthropic","model":"m"}]`, "opus", map[string]llm.Provider{"anthropic": b}, nil)
		if err != nil {
			t.Fatal(err)
		}
		set, err := ReadCases(strings.NewReader(`{"cases": {"alert": [{"name": "a", "channel": "alerts", "text": "x", "expected": "reply"}, {"name": "b", "channel": "alerts", "text": "y", "expected": "reply"}]}}`))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 1500*time.Millisecond)
		defer cancel()
		if set.Try(ctx, &Decider{Models: models}, 20); b.all != 16 {
			t.Errorf("%d calls, want the 16 that started before the end", b.all)
		}
	})
}

func TestTheCasesOfTheRepositoryAreValid(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67")
	file, err := os.Open("cases.json")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	set, err := ReadCases(file)
	if err != nil {
		t.Fatal(err)
	}
	if len(set.Prompts) != 0 {
		t.Error("the file replaces a prompt, so it says nothing about the ones of the program")
	}
	verdicts := map[string]map[string]int{}
	for _, c := range set.Cases {
		if verdicts[c.Prompt] == nil {
			verdicts[c.Prompt] = map[string]int{}
		}
		verdicts[c.Prompt][c.Expected]++
	}
	for _, prompt := range Prompts {
		if verdicts[prompt]["reply"] == 0 || verdicts[prompt]["silent"] == 0 {
			t.Errorf("%s: %v, want both verdicts", prompt, verdicts[prompt])
		}
	}
}
