package run

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/llm"
	"lumi/internal/slackapi"
)

const NothingToPost = "NOTHING_TO_POST"

func (r Run) ReadTo() string {
	if r.kind().Late {
		return slackapi.Timestamp(r.CreatedAt)
	}
	return r.SourceTS
}

func (j *job) silent(last turn) bool {
	text := strings.TrimSpace(answerText(last))
	return last.stop == llm.StopEnd && (j.Unattended() && text == NothingToPost || j.InChannel() && text == "")
}

func (s store) endSilently(ctx context.Context, r Run) (ended bool, err error) {
	err = s.locked(ctx, r, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `update runs set state = 'done', outcome = 'silent', steps = $2, ended_at = now()
			where id = $1 and state = 'working' and not exists (select 1 from corrections where run_id = $1)`, r.ID, r.Steps)
		ended = tag.RowsAffected() == 1
		return err
	})
	return ended, err
}
