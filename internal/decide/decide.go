package decide

import (
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"

	"lumi/internal/llm"
	"lumi/internal/schema"
)

const Purpose = "decide"

var (
	//go:embed prompts/thread.md
	inThread string
	//go:embed prompts/message.md
	ofPerson string
	//go:embed prompts/alert.md
	ofApp string
)

var verdict = schema.Object(schema.Need("verdict", schema.String("").OneOf("reply", "silent")))

type Decider struct {
	Models  *llm.Catalog
	Model   string
	Prompts map[string]string
}

func (d *Decider) InThread(ctx context.Context, who llm.Caller, t Thread) (bool, error) {
	return d.ask(ctx, who, cmp.Or(d.Prompts[forThread], inThread), t.text())
}

func (d *Decider) NewMessage(ctx context.Context, who llm.Caller, n New) (bool, error) {
	if n.App {
		return d.ask(ctx, who, cmp.Or(d.Prompts[forAlert], ofApp), n.text())
	}
	return d.ask(ctx, who, cmp.Or(d.Prompts[forMessage], ofPerson), n.text())
}

func (d *Decider) ask(ctx context.Context, who llm.Caller, instructions, text string) (bool, error) {
	who.Purpose = Purpose
	raw, err := d.Models.Ask(ctx, d.Models.Model(d.Model), llm.Request{
		System:   []string{strings.TrimSpace(instructions)},
		Messages: []llm.Message{{Role: llm.User, Blocks: []llm.Block{{Kind: llm.Text, Text: text}}}},
		Schema:   verdict,
		For:      who,
	})
	if err != nil {
		return false, err
	}
	var answer struct{ Verdict string }
	if err := json.Unmarshal(raw, &answer); err != nil || (answer.Verdict != "reply" && answer.Verdict != "silent") {
		return false, fmt.Errorf("the model gave the verdict %q", answer.Verdict)
	}
	return answer.Verdict == "reply", nil
}
