package run

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/llm"
	"lumi/internal/schema"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
)

const silence = "stay_silent"

func staySilent() tool.Tool {
	return tool.New(tool.Spec{
		Name:        silence,
		Description: "Post nothing for this run. Call it when the instructions say this time needs no message, then end without an answer.",
		Input:       schema.Object(),
		Public:      true,
		Always:      true,
	}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "Nothing will be posted. End now without an answer."}, nil
	})
}

type unseen struct{}

func (unseen) Working(context.Context, Run)            {}
func (unseen) Calling(context.Context, Run, llm.Block) {}
func (unseen) Ended(context.Context, Run)              {}

func (e *Engine) observer(r Run) Observer {
	if r.Unattended() {
		return unseen{}
	}
	return e.Observer
}

func (r Run) ReadTo() string {
	if r.Unattended() || r.kind().Repeats || r.Kind == Change {
		return slackapi.Timestamp(r.CreatedAt)
	}
	return r.SourceTS
}

func (j *job) silent(last turn) bool {
	if j.InChannel() && last.stop == llm.StopEnd && strings.TrimSpace(llm.JoinText(last.Blocks)) == "" {
		return true
	}
	return j.Unattended() && slices.ContainsFunc(j.turns, func(t turn) bool {
		return t.Run == j.ID && slices.ContainsFunc(calls(t), func(b llm.Block) bool { return b.Name == silence })
	})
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
