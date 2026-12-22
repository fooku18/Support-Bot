package request

import (
	"context"
	"sync"

	"lumi/internal/slackapi"
)

const (
	fileBlock   = `b->>'id' <> '' and b->>'kind' in ('text', 'image', 'document')`
	fileDeleted = "The file that stood here was deleted in Slack, so you cannot see it any more. If it matters, say so."
)

func (c *Composer) keptFiles(ctx context.Context, slack *slackapi.Client, conversation string) (map[string]int, error) {
	rows, err := c.DB.Query(ctx, `select b->>'id', coalesce(length(b->>'data'), 0) / 4 * 3
		from messages m, jsonb_array_elements(m.blocks) b where m.conversation_id = $1 and m.role = 'user' and `+fileBlock, conversation)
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
	_, err = c.DB.Exec(ctx, `update messages set blocks = (
			select jsonb_agg(case when b->>'id' = any($2) and `+fileBlock+` then jsonb_build_object('kind', 'text', 'text', $3::text) else b end order by n)
			from jsonb_array_elements(blocks) with ordinality as e(b, n))
		where conversation_id = $1 and role = 'user' and exists (select 1 from jsonb_array_elements(blocks) b where b->>'id' = any($2) and `+fileBlock+`)`,
		conversation, gone, fileDeleted)
	return kept, err
}

func (c *Composer) gone(ctx context.Context, slack *slackapi.Client, kept map[string]int) []string {
	var wait sync.WaitGroup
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
