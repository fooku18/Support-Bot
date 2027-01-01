package run

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/tool"
)

const ReadAttachment = "read_attachment"

func PartOf(file string) string { return "Attachment " + file + ", version " }

type partTurn struct {
	Epoch  int             `db:"epoch"`
	Seq    int             `db:"seq"`
	Blocks json.RawMessage `db:"blocks"`
}

type partResult struct {
	Run    string          `db:"run_id"`
	Call   string          `db:"call_id"`
	Result json.RawMessage `db:"result"`
}

func RemoveParts(ctx context.Context, d *db.DB, conversation, note string, files []string) error {
	gone := func(text string) bool {
		return slices.ContainsFunc(files, func(file string) bool { return strings.HasPrefix(text, PartOf(file)) })
	}
	return d.Tx(ctx, func(tx pgx.Tx) error {
		turns, err := db.All[partTurn](ctx, tx, "select epoch, seq, blocks from messages where conversation_id = $1 and role = 'user' and strpos(blocks::text, $2) > 0", conversation, `"`+ReadAttachment+`"`)
		if err != nil {
			return err
		}
		for _, t := range turns {
			var blocks []llm.Block
			if err := json.Unmarshal(t.Blocks, &blocks); err != nil {
				return err
			}
			changed := false
			for i, b := range blocks {
				if b.Kind == llm.Result && b.Name == ReadAttachment && gone(b.Text) {
					blocks[i].Text, changed = note, true
				}
			}
			if !changed {
				continue
			}
			raw, err := json.Marshal(blocks)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "update messages set blocks = $4 where conversation_id = $1 and epoch = $2 and seq = $3", conversation, t.Epoch, t.Seq, raw); err != nil {
				return err
			}
		}
		results, err := db.All[partResult](ctx, tx, "select t.run_id, t.call_id, t.result from tool_results t join runs r on r.id = t.run_id where r.conversation_id = $1 and strpos(t.result::text, $2) > 0", conversation, `"text":"Attachment `)
		if err != nil {
			return err
		}
		for _, one := range results {
			var result tool.Result
			if err := json.Unmarshal(one.Result, &result); err != nil {
				return err
			}
			if !gone(result.Text) {
				continue
			}
			result.Text = note
			if _, err := tx.Exec(ctx, "update tool_results set result = $3 where run_id = $1 and call_id = $2", one.Run, one.Call, result); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, "delete from attachments where conversation_id = $1 and file_id = any($2)", conversation, files)
		return err
	})
}
