package review_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"lumi/e2e/rig"
	"lumi/internal/coding/review"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestAReaderIsNotWaitedForWithoutEnd(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-15", "REV-17")
	h := rig.New(t)
	reader := review.Reviewer{Log: h.Log, Send: func(ctx context.Context, _ llm.Model, _ llm.Request) (llm.Reply, error) {
		<-ctx.Done()
		return llm.Reply{}, ctx.Err()
	}}
	read := tool.New(tool.Spec{Name: "read", Input: schema.Object()}, func(ctx context.Context, r tool.Request, _ struct{}) (tool.Result, error) {
		found, err := reader.Read(ctx, r, review.Order{Input: "Read it.", Time: 50 * time.Millisecond})
		return tool.Result{Text: found.Told()}, err
	})
	d := &tool.Dispatcher{Guard: h.Guard, Effects: effect.New(h.DB), Log: h.Log, Latch: func(context.Context, string) error { return nil }}
	out, err := d.Call(t.Context(), []tool.Tool{read}, "read", tool.Request{Subject: h.Ask(rig.Requester, "", "go"), Run: "run", Call: "1", Input: json.RawMessage("{}"), Left: run.Standard.Work})
	if err != nil || out.Error || !strings.Contains(out.Text, "without an independent review: timeout.") {
		t.Errorf("a reader that says nothing gives %+v (%v)", out, err)
	}
}
