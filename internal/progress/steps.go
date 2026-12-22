package progress

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	fewestSteps  = 2
	mostSteps    = 8
	mostUpdates  = 6
	longestTitle = 80
	longestRow   = 330
)

var statuses = []string{"pending", "in_progress", "done", "skipped", "failed"}

type Step struct {
	Title  string `json:"title"`
	Status string `json:"status"`
}

func (b *Board) Tool() tool.Tool {
	type input struct{ Steps []Step }
	return tool.New(tool.Spec{
		Name:        "update_steps",
		Description: fmt.Sprintf("Show or update a compact live progress checklist on the Slack status message for multi-step work (2+ distinct phases or 3+ tool steps). Skip it for simple lookups, routes or quick answers. Always batch update_steps in the same step alongside your next tool call — never spend a standalone turn on it, and never call it alone just to check off the last step before answering. Call only when a step changes status (at most %d updates per segment). Step titles are visible to everyone in the Slack thread: keep them short, plain, and free of secrets, customer PII or raw untrusted text. If a question (ask_user or propose_plan) pauses the run, the checklist clears; call update_steps again after the answer if multiple steps remain.", mostUpdates),
		Input: schema.Object(schema.Need("steps", schema.List(fmt.Sprintf("Ordered list of %d to %d steps replacing the current checklist.", fewestSteps, mostSteps), schema.Object(
			schema.Need("title", schema.String(fmt.Sprintf("Short plain step title (%d chars max, no formatting characters, secrets, customer PII or raw untrusted text).", longestTitle))),
			schema.Need("status", schema.String("").OneOf(statuses...)),
		)))),
		Public: true,
		Always: true,
	}, func(ctx context.Context, r tool.Request, in input) (tool.Result, error) {
		steps, ok := clean(in.Steps)
		if !ok {
			return tool.Result{Text: fmt.Sprintf("Invalid steps: provide %d to %d non-empty step titles (each up to %d characters after removing formatting characters) with valid statuses.", fewestSteps, mostSteps, longestTitle), Error: true}, nil
		}
		raw, err := json.Marshal(steps)
		if err != nil {
			return tool.Result{}, err
		}
		tag, err := b.db.Exec(ctx, `insert into progress (run_id, steps, step_updates) values ($1, $2, 1)
			on conflict (run_id) do update set steps = excluded.steps, step_updates = progress.step_updates + 1 where progress.step_updates < $3`, r.Run, raw, mostUpdates)
		if err != nil {
			return tool.Result{}, err
		}
		if tag.RowsAffected() == 0 {
			return tool.Result{Text: "Step update limit reached for this segment; continue without updating the checklist."}, nil
		}
		b.change(r.Run, func(v *view) { v.steps = steps })
		return tool.Result{Text: "Checklist updated."}, nil
	})
}

func (b *Board) Pin(ctx context.Context, run string, steps []Step) error {
	raw, err := json.Marshal(steps)
	if err != nil {
		return err
	}
	_, err = b.db.Exec(ctx, `insert into progress (run_id, steps, step_updates) values ($1, $2, $3)
		on conflict (run_id) do update set steps = excluded.steps, step_updates = excluded.step_updates`, run, raw, mostUpdates)
	b.change(run, func(v *view) { v.steps = steps })
	return err
}

var (
	formatting = regexp.MustCompile("[*_~`]")
	escapes    = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
)

func oneLine(text string) string {
	return strings.Join(strings.Fields(formatting.ReplaceAllString(text, "")), " ")
}

func safe(title string) string {
	out := escapes.Replace(title)
	for r := []rune(title); len(out) > longestRow; {
		r = r[:len(r)-1]
		out = escapes.Replace(string(r)) + "…"
	}
	return out
}

func clean(steps []Step) ([]Step, bool) {
	if len(steps) < fewestSteps || len(steps) > mostSteps {
		return nil, false
	}
	out := make([]Step, len(steps))
	for i, s := range steps {
		out[i] = Step{oneLine(s.Title), s.Status}
		if n := utf8.RuneCountInString(out[i].Title); n < 1 || n > longestTitle {
			return nil, false
		}
	}
	return out, true
}

func content(line string, steps []Step) (string, []any) {
	small := func(text string) any {
		return render.Block{"type": "context", "elements": []any{render.Block{"type": "mrkdwn", "text": text, "verbatim": true}}}
	}
	now := small("_" + line + "_")
	if steps == nil {
		return line, []any{now}
	}
	done := 0
	rows := make([]string, len(steps))
	for i, s := range steps {
		title := safe(s.Title)
		switch s.Status {
		case "done":
			done++
			rows[i] = "✓ " + title
		case "in_progress":
			rows[i] = "▸ *" + title + "*"
		case "failed":
			rows[i] = "✕ " + title
		case "skipped":
			rows[i] = "– " + title
		default:
			rows[i] = "○ " + title
		}
	}
	return fmt.Sprintf("Working (%d/%d steps)…", done, len(steps)), []any{
		small(fmt.Sprintf("*Working* · %d/%d done", done, len(steps))),
		render.Block{"type": "section", "text": render.Block{"type": "mrkdwn", "text": strings.Join(rows, "\n"), "verbatim": true}},
		now,
	}
}
