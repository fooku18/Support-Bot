package run_test

import (
	"context"
	"strings"
	"testing"

	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func holds(r llm.Request, data string) bool {
	for _, m := range r.Messages {
		for _, b := range m.Blocks {
			if string(b.Data) == data {
				return true
			}
		}
	}
	return false
}

func withFile(data string) func(context.Context, run.Run, settings.Channel) ([]llm.Block, error) {
	return func(_ context.Context, r run.Run, _ settings.Channel) ([]llm.Block, error) {
		blocks := []llm.Block{{Kind: llm.Text, Text: r.Request}}
		if strings.Contains(r.Request, "file") {
			blocks = append(blocks, llm.Block{Kind: llm.Document, ID: "F1", MIME: "application/pdf", Data: []byte(data + r.Request)})
		}
		return blocks, nil
	}
}

func TestRefusedFileDoesNotEndTheThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-18")
	bad := "bad:"
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if holds(r, "bad:file two") {
			return llm.Reply{}, &llm.Failure{Status: 400, Reason: "invalid_request_error"}
		}
		return text("fine")
	})
	b.compose = withFile(bad)
	e, _ := b.engine()
	s := b.ask(e, "file one")
	b.answers(s, 1)
	b.ended(b.follow(e, s, "file two"))
	b.ended(b.follow(e, s, "three"))
	seen := b.model.seen()
	last := seen[len(seen)-1]
	if len(seen) != 4 || holds(last, "bad:file two") || !holds(last, "bad:file one") {
		t.Fatalf("%d requests; the last holds the refused file: %v, the good one: %v", len(seen), holds(last, "bad:file two"), holds(last, "bad:file one"))
	}
	contains(t, last.Messages[2].Blocks[1].Text, "The model provider did not accept this file, so you cannot see it.")
}

func TestOldFileThatIsRefusedGoesToo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-18")
	refuses := false
	b := newBench(t, func(_ context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if refuses && holds(r, "file one") {
			return llm.Reply{}, &llm.Failure{Status: 413, Reason: "request_too_large"}
		}
		return text("fine")
	})
	b.compose = withFile("")
	e, _ := b.engine()
	s := b.ask(e, "file one")
	b.answers(s, 1)
	refuses = true
	b.ended(b.follow(e, s, "two"))
	b.ended(b.follow(e, s, "three"))
	seen := b.model.seen()
	if last := seen[len(seen)-1]; len(seen) != 4 || holds(last, "file one") {
		t.Fatalf("%d requests, the last holds the file: %v", len(seen), holds(last, "file one"))
	}
}

func TestRefusalForAnotherReasonKeepsTheFiles(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-18")
	refuses := true
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		if refuses {
			return llm.Reply{}, &llm.Failure{Status: 400, Reason: "spend limit reached"}
		}
		return text("fine")
	})
	b.compose = withFile("")
	e, _ := b.engine()
	s := b.ask(e, "file one")
	contains(t, b.answers(s, 1)[0], "Something went wrong")
	if n := len(b.model.seen()); n != 2 {
		t.Fatalf("%d requests", n)
	}
	refuses = false
	b.ended(b.follow(e, s, "two"))
	if seen := b.model.seen(); !holds(seen[len(seen)-1], "file one") {
		t.Fatal("the file is gone although it was not the reason")
	}
}

func TestFilesStayWhenTheProviderFailsInBetween(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-18")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		switch n {
		case 2:
			return llm.Reply{}, &llm.Failure{Status: 400, Reason: "invalid_request_error"}
		case 3:
			return llm.Reply{}, &llm.Failure{Status: 500, Reason: "internal server error"}
		}
		return text("fine")
	})
	b.compose = withFile("")
	e, _ := b.engine()
	s := b.ask(e, "file one")
	b.answers(s, 1)
	b.ended(b.follow(e, s, "file two"))
	contains(t, b.answers(s, 2)[1], "Something went wrong")
	if n := len(b.model.seen()); n != 3 {
		t.Fatalf("%d requests: files were taken out although nobody knows that they are the reason", n)
	}
	b.ended(b.follow(e, s, "three"))
	if seen := b.model.seen(); !holds(seen[len(seen)-1], "file two") {
		t.Fatal("the file is gone although the provider only failed in between")
	}
}
