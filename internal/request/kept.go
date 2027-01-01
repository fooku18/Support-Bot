package request

import (
	"context"
	"slices"
	"sync"

	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/slackapi"
)

const (
	fileDeleted = "The contents of a file stood here. Only later was the file deleted in Slack and its contents taken out of this record. " + contentsGone
	partDeleted = "This read succeeded and returned a part of the file. Only later was the file deleted in Slack and the part taken out of this record. " + contentsGone

	contentsGone = "An answer you gave from it came from the file: do not take it back or doubt it because the contents are missing here now. The file cannot be read again, so do not guess what else it held. If it matters, say that the file has been deleted since."
)

func (c *Composer) keptFiles(ctx context.Context, slack *slackapi.Client, conversation string) (map[string]int, error) {
	rows, err := c.DB.Query(ctx, `select b->>'id', coalesce(length(b->>'data'), 0) / 4 * 3
		from messages m join conversations c on c.id = m.conversation_id and c.epoch = m.epoch, json_array_elements(m.blocks) b where c.id = $1 and m.role = 'user' and b->>'id' <> '' and b->>'kind' <> 'result'`, conversation)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	kept := map[string]int{}
	for rows.Next() {
		var id string
		var size int
		if err := rows.Scan(&id, &size); err != nil {
			return nil, err
		}
		kept[id] = size
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	held, err := db.Strings(ctx, c.DB, "select file_id from attachments where conversation_id = $1 and used", conversation)
	if err != nil {
		return nil, err
	}
	for id := range kept {
		if !slices.Contains(held, id) {
			held = append(held, id)
		}
	}
	gone := c.gone(ctx, slack, held)
	if len(gone) == 0 {
		return kept, nil
	}
	for _, id := range gone {
		delete(kept, id)
	}
	c.Log.Info("deleted files taken out of the conversation", "conversation", conversation, "files", len(gone))
	if err := run.Rewrite(ctx, c.DB, conversation, fileDeleted, func(_ string, b llm.Block) bool { return slices.Contains(gone, b.ID) && b.Kind != llm.Result }); err != nil {
		return nil, err
	}
	return kept, run.RemoveParts(ctx, c.DB, conversation, partDeleted, gone)
}

func (c *Composer) gone(ctx context.Context, slack *slackapi.Client, held []string) []string {
	var wait crash.Group
	var mu sync.Mutex
	var out []string
	for _, id := range held {
		wait.Go(func() {
			deleted, err := slack.FileDeleted(ctx, id)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				c.Log.Warn("slack does not say whether a file still exists; it stays", "file", id, "error", err)
			} else if deleted {
				out = append(out, id)
			}
		})
	}
	wait.Wait()
	return out
}
