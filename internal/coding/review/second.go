package review

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"lumi/internal/access"
	"lumi/internal/coding/publish"
	"lumi/internal/llm"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	Blocking = "blocking"
	followUp = "follow-up"

	mostSteps    = 15
	mostFindings = 12
	mostReason   = 600
	mostSection  = 3000
	lastStep     = "This is your last step. Call report_review now with what you have found."
)

//go:embed reviewer.md
var instructions string

type Finding struct {
	Severity string `json:"severity"`
	File     string `json:"file"`
	Line     int    `json:"line,omitempty"`
	Reason   string `json:"reason"`
}

type Report struct {
	Findings    []Finding `json:"findings"`
	Summary     string    `json:"summary"`
	Unavailable string    `json:"unavailable,omitempty"`
}

type Order struct {
	Model  llm.Model
	Effort string
	Input  string
	Tools  []tool.Tool
	Time   time.Duration
}

type Reviewer struct {
	Send func(ctx context.Context, m llm.Model, r llm.Request) (llm.Reply, error)
	Log  *slog.Logger
}

func (v *Reviewer) Read(ctx context.Context, r tool.Request, o Order) (Report, error) {
	limited, cancel := context.WithTimeout(ctx, o.Time)
	defer cancel()
	var found *Report
	tools := append(o.Tools[:len(o.Tools):len(o.Tools)], tool.New(tool.Spec{
		Name:        "report_review",
		Description: "Report the review: every finding and a short summary. Call it once, last.",
		Input: schema.Object(
			schema.Need("findings", schema.List("", schema.Object(
				schema.Need("severity", schema.String("").OneOf(Blocking, followUp)),
				schema.Need("file", schema.String("<checkout>/<path>").Between(1, 300)),
				schema.May("line", schema.Int("").Between(1, 100_000_000)),
				schema.Need("reason", schema.String("The problem, the input or state, the effect.").Between(1, mostReason)),
			)).Between(0, mostFindings)),
			schema.Need("summary", schema.String("One or two sentences on the change as a whole.").Between(0, mostReason)),
		),
	}, func(_ context.Context, _ tool.Request, in Report) (tool.Result, error) {
		found = &in
		return tool.Result{Text: "Recorded. Stop now."}, nil
	}))
	ask := llm.Request{
		System:   []string{strings.TrimSpace(instructions)},
		Messages: []llm.Message{{Role: llm.User, Run: r.Run, Blocks: []llm.Block{{Kind: llm.Text, Text: o.Input}}}},
		Effort:   o.Effort,
		For:      llm.Caller{Purpose: "review", Run: r.Run, Team: r.Team, Channel: r.Channel, Thread: r.Thread, User: r.User},
	}
	for _, t := range tools {
		ask.Tools = append(ask.Tools, llm.ToolDef{Name: t.Name, Description: t.Description, Input: t.Input})
	}
	for step := 1; step <= mostSteps; step++ {
		if err := r.Permitted(ctx); err != nil {
			return Report{}, err
		}
		reply, err := v.Send(limited, o.Model, ask)
		if err != nil {
			return v.failed(ctx, limited, r, "model error", err)
		}
		answer := llm.Message{Role: llm.User, Run: r.Run}
		var pictures []llm.Block
		for i, call := range reply.Blocks {
			if call.Kind != llm.Call {
				continue
			}
			result := tool.Result{Text: "The call was not made: its input was not valid JSON.", Error: true}
			if !call.Error {
				if result, err = r.Use(limited, tools, fmt.Sprintf("review-%d-%d", step, i), call.Name, call.Input); err != nil {
					return v.failed(ctx, limited, r, "error", err)
				}
			}
			answer.Blocks = append(answer.Blocks, llm.Block{Kind: llm.Result, ID: call.ID, Name: call.Name, Text: result.Text, Error: result.Error})
			pictures = append(pictures, result.Images...)
		}
		if found != nil {
			return *found, nil
		}
		if len(answer.Blocks) == 0 {
			break
		}
		answer.Blocks = append(answer.Blocks, pictures...)
		if step == mostSteps-1 {
			answer.Blocks = append(answer.Blocks, llm.Block{Kind: llm.Text, Text: lastStep})
		}
		ask.Messages = append(ask.Messages, llm.Message{Role: llm.Assistant, Run: r.Run, Blocks: reply.Blocks}, answer)
	}
	return Report{Unavailable: "no report"}, nil
}

func (v *Reviewer) failed(ctx, limited context.Context, r tool.Request, what string, err error) (Report, error) {
	if ctx.Err() != nil {
		return Report{}, ctx.Err()
	}
	if access.IsDenied(err) {
		return Report{}, err
	}
	if errors.Is(limited.Err(), context.DeadlineExceeded) {
		what = "timeout"
	}
	v.Log.Warn("a change goes without its review", "run", r.Run, "reason", what, "error", err)
	return Report{Unavailable: what}, nil
}

func (r Report) Count(severity string) (n int) {
	for _, f := range r.Findings {
		if f.Severity == severity {
			n++
		}
	}
	return n
}

func (f Finding) place() string {
	if f.Line > 0 {
		return fmt.Sprintf("%s:%d", f.File, f.Line)
	}
	return f.File
}

var (
	closing = regexp.MustCompile(`(?i)\b(clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)(:? )`)
	escape  = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
)

func inline(text string) string {
	text = escape.Replace(publish.Quiet(strings.Join(strings.Fields(text), " "), 2*mostReason))
	return closing.ReplaceAllString(text, "$1\u2060$2")
}

func (r Report) Section() string {
	if r.Unavailable != "" {
		return "## Independent review\n\nReview: unavailable (" + inline(r.Unavailable) + ")."
	}
	head := fmt.Sprintf("## Independent review\n\n<details><summary>Advisory, does not block: %d blocking, %d follow-up</summary>\n\n", r.Count(Blocking), len(r.Findings)-r.Count(Blocking))
	const tail = "\n\n</details>"
	more := func(left int) string { return fmt.Sprintf("\n- … and %d more findings", left) }
	body := ""
	if strings.TrimSpace(r.Summary) != "" {
		body = "Summary: " + inline(r.Summary) + "\n"
	}
	room := mostSection - utf8.RuneCountInString(head+tail+more(mostFindings))
	for i, f := range r.Findings {
		line := fmt.Sprintf("\n- **%s** `%s`: %s", f.Severity, strings.ReplaceAll(inline(f.place()), "`", "'"), inline(f.Reason))
		if utf8.RuneCountInString(body+line) > room {
			body += more(len(r.Findings) - i)
			break
		}
		body += line
	}
	if body == "" {
		body = "No findings."
	}
	return head + strings.TrimSpace(body) + tail
}

func (r Report) Told() string {
	if r.Unavailable != "" {
		return "The change was published without an independent review: " + r.Unavailable + "."
	}
	if len(r.Findings) == 0 {
		return "The independent review of this change found nothing."
	}
	lines := []string{"An independent review by another reader found these points. They are advice, stand in the merge request and hold nothing back. Check each: correct what is right and publish again, and name in your answer a blocking one you leave as it is, with the reason."}
	for _, f := range r.Findings {
		lines = append(lines, fmt.Sprintf("- %s %s: %s", f.Severity, f.place(), strings.Join(strings.Fields(f.Reason), " ")))
	}
	return strings.Join(lines, "\n")
}
