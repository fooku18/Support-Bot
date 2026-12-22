package run

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/llm"
)

const fileRefused = "The model provider did not accept this file, so you cannot see it. If it matters, say so."

func Rewrite(ctx context.Context, d *db.DB, conversation, note string, which func(message int, b llm.Block) bool) error {
	turns, err := store{d}.history(ctx, conversation)
	if err != nil {
		return err
	}
	messages, changed := llm.Replace((&job{turns: turns}).messages(), note, which)
	return d.Tx(ctx, func(tx pgx.Tx) error {
		for _, i := range changed {
			raw, err := json.Marshal(messages[i].Blocks)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "update messages set blocks = $3 where conversation_id = $1 and seq = $2", conversation, i, raw); err != nil {
				return err
			}
		}
		return nil
	})
}

func refused(err error) bool {
	f, ok := errors.AsType[*llm.Failure](err)
	return ok && (f.Status == http.StatusBadRequest || f.Status == http.StatusRequestEntityTooLarge)
}

func isFile(b llm.Block) bool { return b.Kind == llm.Image || b.Kind == llm.Document }

func (e *Engine) send(ctx context.Context, j *job, r llm.Request) (llm.Reply, error) {
	reply, first := e.Models.Send(ctx, j.model, r)
	if !refused(first) || j.Steps > 0 {
		return reply, first
	}
	newest := len(j.turns) - 1
	for _, from := range slices.Compact([]int{newest, 0}) {
		which := func(i int, b llm.Block) bool { return i >= from && isFile(b) }
		messages, changed := llm.Replace(j.messages(), fileRefused, which)
		if len(changed) == 0 {
			continue
		}
		r.Messages = messages
		reply, err := e.Models.Send(ctx, j.model, r)
		if ctx.Err() != nil {
			return llm.Reply{}, err
		}
		if err != nil {
			continue
		}
		e.Log.Warn("the provider accepts the conversation only without its files", "run", j.ID, "all", from == 0, "reason", first)
		if err := Rewrite(ctx, e.DB, j.ConversationID, fileRefused, which); err != nil {
			return llm.Reply{}, err
		}
		for i := range j.turns {
			j.turns[i].Blocks = messages[i].Blocks
		}
		return reply, nil
	}
	return llm.Reply{}, first
}
