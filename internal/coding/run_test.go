//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/rig"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type script func(n int, r llm.Request) (name string, in object, answer string)

func (s script) Send(_ context.Context, _ llm.Model, r llm.Request) (llm.Reply, error) {
	n := 0
	for _, m := range r.Messages {
		if m.Role == llm.Assistant && m.Run == r.For.Run {
			n++
		}
	}
	name, in, answer := s(n, r)
	if name == "" {
		return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: answer}}, Stop: llm.StopEnd}, nil
	}
	raw, _ := json.Marshal(in)
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Call, ID: "toolu", Name: name, Input: raw}}, Stop: llm.StopCalls}, nil
}

func (b *bench) work(kind string, s script) (outcome, conversation string) {
	b.T.Helper()
	models, err := llm.NewCatalog(`[{"key":"m","route":"fake","model":"m"}]`, "m", map[string]llm.Provider{"fake": s}, func(llm.Model, int, *llm.Failure, time.Duration) {})
	b.Must(err)
	ctx, cancel := context.WithCancel(context.Background())
	effects := effect.New(b.DB)
	e := run.New(ctx, run.Config{
		DB: b.DB, Guard: b.Guard, Models: models, Effects: effects, Limits: run.Standard, Budget: b.svc.Budget(run.Standard), Log: b.Log, Now: b.Clock.Now, Sleep: b.Clock.Sleep,
		Compose: func(context.Context, run.Run, settings.Channel) ([]llm.Block, error) {
			return []llm.Block{{Kind: llm.Text, Text: "change it"}}, nil
		},
		Offer:      b.svc.Offer,
		Observer:   run.Observers{b.svc},
		Dispatcher: &tool.Dispatcher{Guard: b.Guard, Effects: effects, Latch: run.Latch(b.DB), Log: b.Log},
	})
	defer func() { cancel(); e.Wait() }()
	thread := b.Ask(rig.Requester, "", "change it")
	b.Must(b.DB.Tx(ctx, func(tx pgx.Tx) error {
		var err error
		conversation, _, err = run.Accept(ctx, tx, run.Start{Subject: thread, EventKey: thread.Source, Kind: kind, Text: "change it"})
		return err
	}))
	e.Wake(conversation)
	for done, results := false, 0; !done; {
		rig.Eventually(b.T, "the next result of the run", func() bool {
			before := results
			b.Must(b.DB.QueryRow(ctx, "select state = 'done', answer, (select count(*) from tool_results where run_id = runs.id) from runs where conversation_id = $1", conversation).Scan(&done, &outcome, &results))
			return done || results > before
		})
	}
	e.Wait()
	b.svc.Wait()
	return outcome, conversation
}

func TestARunChangesCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-1", "SBX-16", "SBX-28")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	var system string
	answer, conversation := b.work(run.Mention, func(n int, r llm.Request) (string, object, string) {
		system = strings.Join(r.System, "\n")
		switch {
		case n == 0:
			return "clone_repository", object{"project": "group/app"}, ""
		case n <= 30:
			return "exec", object{"command": fmt.Sprintf("echo %d > a.txt", n)}, ""
		}
		return "", nil, "changed"
	})
	if answer != "changed" {
		t.Errorf("a run of 32 steps ends with %q", answer)
	}
	b.contains(system, "150", "## Repositories", "## Work in the sandbox")
	var changes string
	b.Must(b.DB.QueryRow(t.Context(), "select changes from checkouts where conversation_id = $1", conversation).Scan(&changes))
	if len(changes) != 40 {
		t.Errorf("after the run the stored changes are %q", changes)
	}
	var names []string
	b.work(run.Reply, func(_ int, r llm.Request) (string, object, string) {
		for _, one := range r.Tools {
			names = append(names, one.Name)
		}
		return "", nil, "read"
	})
	if !slices.Contains(names, "read_file") || slices.Contains(names, "write_file") || slices.Contains(names, "exec") {
		t.Errorf("a run that may change nothing has the tools %q", names)
	}
}
