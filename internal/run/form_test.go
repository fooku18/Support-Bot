package run_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

const wantsBold = "It must be bold."

func boldly(_ context.Context, _ run.Run, answer string) ([]string, error) {
	if strings.HasPrefix(answer, "**") {
		return nil, nil
	}
	return []string{wantsBold}, nil
}

func (b *bench) late(text string) {
	b.T.Helper()
	_, err := b.DB.Exec(context.Background(), "insert into corrections (run_id, source_ts, text) select id, '9999999999.000001', $1 from runs", text)
	b.Must(err)
}

func TestAnAnswerWithAFormGoesBackLikeThatToAnAlert(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-47", "REP-49", "REP-50", "REP-51", "REP-52", "MDL-24", "MDL-25")
	half := llm.Block{Kind: llm.Text, Text: "HALF"}
	for name, c := range map[string]struct {
		second func() (llm.Reply, error)
		posted string
	}{
		"holds":        {func() (llm.Reply, error) { return text("**Done.**") }, "**Done.**"},
		"misses again": {func() (llm.Reply, error) { return text("Still plain.") }, "Still plain."},
		"refused":      {func() (llm.Reply, error) { return llm.Reply{Stop: llm.StopRefuse, Blocks: []llm.Block{half}}, nil }, "Plain."},
		"output limit": {func() (llm.Reply, error) { return llm.Reply{Stop: llm.StopLength, Blocks: []llm.Block{half}}, nil }, "Plain."},
		"calls a tool": {func() (llm.Reply, error) {
			return llm.Reply{Stop: llm.StopCalls, Blocks: []llm.Block{{Kind: llm.Call, ID: "c1", Name: "lookup", Input: json.RawMessage("{}")}}}, nil
		}, "Plain."},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
				switch n {
				case 1:
					return text("Plain.")
				case 2:
					return c.second()
				}
				return text("**fine**")
			}, lookup(more))
			b.part.Form = boldly
			e, _ := b.engine()
			s := b.ask(e, "go")
			b.ended(s)
			got, seen := b.answers(s, 1), b.model.seen()
			if len(got) != 1 || !strings.HasPrefix(got[0], c.posted) || len(seen) != 2 || !seen[1].NoTools {
				t.Fatalf("%d requests, posts %q", len(seen), got)
			}
			contains(t, llm.JoinText(seen[1].Messages[2].Blocks), goesBack, wantsBold)
			b.follow(e, s, "and now?")
			b.answers(s, 2)
			if later := said(b.model.seen()[2]); strings.Contains(later, goesBack) || strings.Contains(later, "HALF") || !strings.Contains(later, "assistant: "+c.posted) {
				t.Errorf("a later request reads:\n%s", later)
			}
		})
	}
}

func TestTheSecondTryReadsNoCorrection(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-17", "REP-48", "REP-49")
	for _, restart := range []bool{false, true} {
		t.Run(fmt.Sprintf("restart=%v", restart), func(t *testing.T) {
			var b *bench
			held, once := make(chan struct{}), sync.Once{}
			b = newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
				switch {
				case n == 1:
					return text("Plain.")
				case n == 2 && restart:
					once.Do(func() { close(held) })
					<-ctx.Done()
					return llm.Reply{}, ctx.Err()
				case n == 2:
					b.late("in euros")
				}
				return text("**Done.**")
			})
			b.part.Form = boldly
			e, stop := b.engine()
			s := b.ask(e, "go")
			if restart {
				<-held
				stop()
				b.late("in euros")
				b.recovered()
			}
			b.ended(s)
			contains(t, b.answers(s, 1)[0], "**Done.**", "arrived after I finished, so this answer does not include it")
			for _, r := range b.model.seen() {
				if strings.Contains(said(r), "in euros") {
					t.Errorf("the second try reads:\n%s", said(r))
				}
			}
		})
	}
}

func TestACrashInTheSecondTryOfAnyRunPostsTheAnswerInHand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "OPS-9")
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return text("Plain.")
		}
		panic("a bug")
	})
	b.part.Form = boldly
	e, _ := b.engine()
	s := b.ask(e, "go")
	if got := b.ended(s); got != "answer" {
		t.Errorf("outcome %q", got)
	}
	contains(t, b.answers(s, 1)[0], "Plain.")
}

func (b *bench) delivered(s access.Subject) (id, ts string) {
	b.T.Helper()
	b.ended(s)
	b.Must(b.DB.QueryRow(context.Background(), "select id::text, answer_ts from runs where source_ts = $1", s.Source).Scan(&id, &ts))
	return id, ts
}

func TestAnAnswerIsBuiltAgainWithItsState(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-45", "FBK-1", "SLK-16", "SLK-17")
	b := newBench(t, inTurn(longAnswer()))
	state := "one"
	b.part.State = func(context.Context, run.Run) ([]any, string, error) {
		return []any{render.Context("state " + state)}, "state " + state, nil
	}
	b.part.Buttons = func(context.Context, run.Run, bool) []any {
		return []any{render.Buttons("last", render.Button{Action: "last", Text: "Last", Value: "x"})}
	}
	e, _ := b.engine()
	s := b.ask(e, "go")
	id, ts := b.delivered(s)
	before, _ := b.Slack.Message(rig.Channel, ts)
	posts := len(b.Own(s.Thread))
	_, err := b.DB.Exec(t.Context(), "update runs set model = 'retired'")
	b.Must(err)
	state = "two"
	b.Must(e.Reshow(t.Context(), id, s))
	after, _ := b.Slack.Message(rig.Channel, ts)
	contains(t, string(after.Blocks), "state two", "*retired*")
	contains(t, string(before.Blocks), "state one")
	blocks := string(after.Blocks)
	if strings.Index(blocks, "Done") > strings.Index(blocks, "state two") || strings.Index(blocks, "state two") > strings.Index(blocks, `"last"`) {
		t.Errorf("the order of the blocks: %s", blocks)
	}
	if after.Text != before.Text || len(b.Own(s.Thread)) != posts {
		t.Errorf("the answer changed from %q to %q", before.Text, after.Text)
	}
	b.Slack.SetFault(nil)
	b.Slack.Delete(rig.Channel, ts)
	if err := e.Reshow(t.Context(), id, s); slacktransport.Code(err) != "message_not_found" {
		t.Errorf("a deleted answer gives %v", err)
	}
}

func TestAStateNobodyCanReadHoldsTheAnswerBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-45")
	b := newBench(t, inTurn("fine", ""))
	broken := true
	b.part.State = func(_ context.Context, r run.Run) ([]any, string, error) {
		if broken {
			broken = false
			return nil, "", fmt.Errorf("the database is away")
		}
		return []any{render.Context("the state")}, "the state", nil
	}
	e, _ := b.engine()
	s := b.ask(e, "go")
	id, ts := b.delivered(s)
	m, _ := b.Slack.Message(rig.Channel, ts)
	contains(t, string(m.Blocks), "the state")
	if n := len(m.Versions); n != 1 || len(b.answers(s, 1)) != 1 {
		t.Errorf("%d versions", n)
	}
	b.follow(e, s, "more")
	var stopped fakeslack.Message
	rig.Eventually(t, "the notice", func() bool {
		for _, one := range b.Own(s.Thread) {
			if strings.Contains(one.Text, "Try again") {
				stopped = one
			}
		}
		return stopped.TS != ""
	})
	if strings.Contains(string(stopped.Blocks), "the state") {
		t.Error("a notice shows a state")
	}
	_, err := b.DB.Exec(t.Context(), "update runs set state = 'working' where id::text = $1", id)
	b.Must(err)
	b.Must(e.Reshow(t.Context(), id, s))
	if now, _ := b.Slack.Message(rig.Channel, ts); len(now.Versions) != 1 {
		t.Error("an answer was edited before its run was done")
	}
	_, err = b.DB.Exec(t.Context(), "update runs set state = 'done', ended_at = $2 where id::text = $1", id, time.Now())
	b.Must(err)
}
