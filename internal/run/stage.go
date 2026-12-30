package run

import (
	"cmp"
	"context"
	"fmt"
	"slices"

	"lumi/internal/llm"
	"lumi/internal/settings"
)

type Stage struct {
	Limits Limits
	Model  string
	Coding bool
	Begins *Beginning
}

type Beginning struct {
	Run    string
	Call   string
	Text   string
	Afresh bool
}

type Staging func(ctx context.Context, r Run, channel settings.Channel) (Stage, error)

func (r Run) MayChange() bool { return r.kind().Changes && r.before == "" && !r.Direct() }

func (e *Engine) enter(ctx context.Context, j *job) (err error) {
	j.stage = Stage{Limits: e.Limits}
	if e.Stage != nil {
		if j.stage, err = e.Stage(ctx, j.Run, j.channel); err != nil {
			return err
		}
	}
	if limits := &j.stage.Limits; j.InChannel() {
		limits.Steps, limits.Work = min(limits.Steps, Standard.Steps), min(limits.Work, Standard.Work)
	}
	j.model = e.Models.Model(cmp.Or(j.stage.Model, j.Model, j.channel.Model))
	if j.Model != "" && j.Model != j.model.Key {
		j.sent = llm.Sent{}
		e.Log.Info("another model goes on", "run", j.ID, "from", j.Model, "to", j.model.Key)
	}
	j.Model = j.model.Key
	return nil
}

func (j *job) messages() []llm.Message {
	turns, out := j.turns, []llm.Message{}
	if b := j.stage.Begins; b != nil {
		if at := j.resultOf(b.Run, b.Call); at < 0 || b.Afresh {
			out = append(out, llm.Message{Role: llm.User, Run: b.Run, Blocks: []llm.Block{{Kind: llm.Text, Text: b.Text}}})
			turns = turns[at+1:]
		}
	}
	for _, t := range asPosted(turns, j.ID) {
		if !j.Apart() || t.Run == j.ID {
			out = append(out, t.Message)
		}
	}
	return out
}

func (j *job) resultOf(run, call string) int {
	for i, t := range j.turns {
		if t.Run == run && slices.ContainsFunc(t.Blocks, func(b llm.Block) bool { return b.Kind == llm.Result && keyOf(i-1, b.ID) == call }) {
			return i
		}
	}
	return -1
}

func keyOf(at int, call string) string { return fmt.Sprintf("%d:%s", at, call) }
