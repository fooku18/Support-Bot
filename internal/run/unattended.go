package run

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/llm"
	"lumi/internal/redact"
	"lumi/internal/schema"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
)

const (
	silence       = "stay_silent"
	longestReason = 500
)

type silenceInput struct {
	Reason string `json:"reason"`
}

func staySilent() tool.Tool {
	return tool.New(tool.Spec{
		Name:        silence,
		Description: "Post nothing for this run. Call it when the instructions say this time needs no message, then end without an answer.",
		Input: schema.Object(
			schema.Need("reason", schema.String("Why nothing is posted, in one or two sentences: what you checked and what decided it. Only the operators read it, in their log. Name no people and quote no messages.")),
		),
		Public: true,
		Always: true,
	}, func(context.Context, tool.Request, silenceInput) (tool.Result, error) {
		return tool.Result{Text: "Nothing will be posted. End now without an answer."}, nil
	})
}

func (r Run) ReadTo() string {
	if r.kind().Late {
		return slackapi.Timestamp(r.CreatedAt)
	}
	return r.SourceTS
}

func (j *job) silent(last turn) bool {
	if j.InChannel() && last.stop == llm.StopEnd && strings.TrimSpace(llm.JoinText(last.Blocks)) == "" {
		return true
	}
	return j.Unattended() && len(j.silences()) > 0
}

func (j *job) silences() (found []llm.Block) {
	for _, t := range j.turns {
		if t.Run == j.ID {
			found = append(found, slices.DeleteFunc(calls(t), func(b llm.Block) bool { return b.Name != silence })...)
		}
	}
	return found
}

func (j *job) whySilent() string {
	asked := j.silences()
	for _, call := range slices.Backward(asked) {
		var in silenceInput
		if json.Unmarshal(call.Input, &in) != nil || strings.TrimSpace(in.Reason) == "" {
			continue
		}
		reason := []rune(redact.Text(strings.TrimSpace(in.Reason)))
		return string(reason[:min(len(reason), longestReason)])
	}
	if len(asked) > 0 {
		return "(stay_silent without a reason)"
	}
	return "(empty answer)"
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
