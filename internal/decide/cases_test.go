package decide

import (
	"context"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/llm"
	"lumi/internal/spec"
)

type provider struct {
	sync.Mutex
	takes     time.Duration
	held      time.Time
	refuses   func(request int) bool
	now, most int
	starts    []time.Time
}

func (p *provider) Send(context.Context, llm.Model, llm.Request) (llm.Reply, error) {
	p.Lock()
	p.starts = append(p.starts, time.Now())
	refused := p.refuses != nil && p.refuses(len(p.starts))
	p.now++
	p.most = max(p.most, p.now)
	p.Unlock()
	time.Sleep(max(p.takes, time.Until(p.held)))
	p.Lock()
	defer p.Unlock()
	p.now--
	if refused {
		return llm.Reply{}, &llm.Failure{Status: http.StatusTooManyRequests, Reason: "slow down", Retry: true}
	}
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: `{"verdict":"reply"}`}}, Stop: llm.StopEnd}, nil
}

func (p *provider) try(ctx context.Context, t *testing.T, times int) ([]Result, bool) {
	t.Helper()
	models, err := llm.NewCatalog(`[{"key":"opus","route":"anthropic","model":"m"}]`, "opus", map[string]llm.Provider{"anthropic": p}, nil)
	if err != nil {
		t.Fatal(err)
	}
	set, err := ReadCases(strings.NewReader(`{"cases": {"alert": [{"name": "a", "channel": "alerts", "text": "x", "expected": "reply"}, {"name": "b", "channel": "alerts", "text": "y", "expected": "silent"}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	return set.Try(ctx, &Decider{Models: models}, times)
}

func TestACallStartsEveryTwoSeconds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67", "REP-70")
	for held, most := range map[time.Duration]int{0: 1, time.Minute: 8} {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			p := &provider{takes: 100 * time.Millisecond, held: start.Add(held)}
			results, limited := p.try(t.Context(), t, 10)
			if len(p.starts) != 20 || p.most != most || results[0].Right != 10 || results[1].Wrong != 10 || limited {
				t.Fatalf("held for %s: %d calls, %d at once, limited %v, results %+v", held, len(p.starts), p.most, limited, results)
			}
			for i, at := range p.starts {
				want := time.Duration(i) * 2 * time.Second
				if held > 0 && i >= most {
					want = held + time.Duration(i-most)*2*time.Second
				}
				if got := at.Sub(start); got != want {
					t.Errorf("held for %s: call %d starts after %s, want %s", held, i+1, got, want)
				}
			}
		})
	}
}

func TestAnInterruptedRunEndsBetweenTwoCalls(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-70")
	synctest.Test(t, func(t *testing.T) {
		p, start := &provider{takes: 100 * time.Millisecond}, time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		results, limited := p.try(ctx, t, 20)
		if took := time.Since(start); took != 5*time.Second || len(p.starts) != 3 || limited || results[0].NotMade != 17 || results[1].NotMade != 20 {
			t.Errorf("%d calls, ended after %s, limited %v, results %+v", len(p.starts), took, limited, results)
		}
	})
}

func TestARunStopsAtTheLimitOfTheProvider(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-71")
	for name, c := range map[string]struct {
		refuses       func(request int) bool
		right, failed int
	}{
		"the second try succeeds": {func(request int) bool { return request == 3 }, 3, 0},
		"the second try fails":    {func(request int) bool { return request >= 3 }, 2, 1},
	} {
		synctest.Test(t, func(t *testing.T) {
			p := &provider{takes: 100 * time.Millisecond, refuses: c.refuses}
			results, limited := p.try(t.Context(), t, 10)
			if first := results[0]; !limited || len(p.starts) != 4 || first.Right != c.right || first.Failed != c.failed || first.NotMade != 7 || results[1].NotMade != 10 || results[1].Name != "b" {
				t.Errorf("%s: %d requests, limited %v, results %+v", name, len(p.starts), limited, results)
			}
		})
	}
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
