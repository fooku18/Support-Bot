package run

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/llm"
)

const fileRefused = "The model provider did not accept this file, so you cannot see it. If it matters, say so."

func Rewrite(ctx context.Context, d *db.DB, conversation, note string, gone func(run string, b llm.Block) bool) error {
	turns, err := store{db: d}.history(ctx, conversation)
	if err != nil {
		return err
	}
	return d.Tx(ctx, func(tx pgx.Tx) error {
		for seq, t := range turns {
			blocks, changed := replace(t.Run, t.Blocks, note, gone)
			if !changed {
				continue
			}
			raw, err := json.Marshal(blocks)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "update messages m set blocks = $3 from conversations c where c.id = $1 and m.conversation_id = c.id and m.epoch = c.epoch and m.seq = $2", conversation, seq, raw); err != nil {
				return err
			}
		}
		return nil
	})
}

func replace(run string, blocks []llm.Block, note string, gone func(run string, b llm.Block) bool) (out []llm.Block, changed bool) {
	out = make([]llm.Block, 0, len(blocks))
	for _, b := range blocks {
		if gone(run, b) {
			b, changed = llm.Block{Kind: llm.Text, Text: note}, true
		}
		out = append(out, b)
	}
	return out, changed
}

func refused(err error) bool {
	f, ok := errors.AsType[*llm.Failure](err)
	return ok && (f.Status == http.StatusBadRequest || f.Status == http.StatusRequestEntityTooLarge)
}

func isFile(b llm.Block) bool { return b.Kind == llm.Image || b.Kind == llm.Document }

func (e *Engine) think(ctx context.Context, j *job, r llm.Request) (llm.Reply, error) {
	reply, first := e.Models.Send(ctx, j.model, r)
	if !refused(first) || j.Steps > 0 {
		return reply, first
	}
	for _, all := range []bool{false, true} {
		gone := func(run string, b llm.Block) bool { return (all || run == j.ID) && isFile(b) }
		fewer := false
		for i, m := range r.Messages {
			blocks, changed := replace(m.Run, m.Blocks, fileRefused, gone)
			r.Messages[i].Blocks, fewer = blocks, fewer || changed
		}
		if !fewer {
			continue
		}
		reply, err := e.Models.Send(ctx, j.model, r)
		if ctx.Err() == nil && refused(err) {
			continue
		}
		if err != nil {
			return llm.Reply{}, err
		}
		e.Log.Warn("the provider accepts the conversation only without its files", "run", j.ID, "all", all, "reason", first)
		if err := e.store.insist(ctx, func() error { return Rewrite(ctx, e.DB, j.ConversationID, fileRefused, gone) }); err != nil {
			return llm.Reply{}, err
		}
		for i, t := range j.turns {
			j.turns[i].Blocks, _ = replace(t.Run, t.Blocks, fileRefused, gone)
		}
		return reply, nil
	}
	return llm.Reply{}, first
}
