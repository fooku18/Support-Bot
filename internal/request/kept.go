package request

import (
	"context"
	"slices"
	"sync"

	"lumi/internal/crash"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/slackapi"
)

const fileDeleted = "The file that stood here was deleted in Slack, so you cannot see it any more. If it matters, say so."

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
	gone := c.gone(ctx, slack, kept)
	if len(gone) == 0 {
		return kept, nil
	}
	for _, id := range gone {
		delete(kept, id)
	}
	c.Log.Info("deleted files taken out of the conversation", "conversation", conversation, "files", len(gone))
	return kept, run.Rewrite(ctx, c.DB, conversation, fileDeleted, func(_ string, b llm.Block) bool { return slices.Contains(gone, b.ID) && b.Kind != llm.Result })
}

func (c *Composer) gone(ctx context.Context, slack *slackapi.Client, kept map[string]int) []string {
	var wait crash.Group
	var mu sync.Mutex
	var out []string
	for id := range kept {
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
