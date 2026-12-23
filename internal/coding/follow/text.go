package follow

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"lumi/internal/coding/publish"
	"lumi/internal/gitlabapi"
	"lumi/internal/redact"
	"lumi/internal/render"
)

var (
	address  = regexp.MustCompile(`^https://[^\s<>()\[\]"\\]+$`)
	markdown = regexp.MustCompile("[\\\\`*_~\\[\\]#|]")
)

func oneLine(text string) string { return strings.Join(strings.Fields(redact.Text(text)), " ") }

func plain(text string) string {
	return render.Escape(markdown.ReplaceAllString(oneLine(text), `\$0`))
}

func code(text string) string {
	return "`" + render.Escape(cut(strings.ReplaceAll(oneLine(text), "`", "'"), 200)) + "`"
}

func cut(text string, most int) string {
	if utf8.RuneCountInString(text) <= most {
		return text
	}
	return string([]rune(text)[:most-1]) + "…"
}

func link(label, url string) string {
	if !address.MatchString(url) {
		return plain(label)
	}
	return "[" + plain(label) + "](" + url + ")"
}

func short(commit string) string { return code(commit[:min(len(commit), 8)]) }

func orElse(text, fallback string) string {
	if text == "" {
		return fallback
	}
	return text
}

func pipeline(p *gitlabapi.Pipeline) string { return link(fmt.Sprintf("pipeline %d", p.ID), p.WebURL) }

var pipelines = map[string]string{
	"success": "passed", "manual": "waiting for a manual job", "waiting_for_resource": "waiting for a resource", "preparing": "preparing", "scheduled": "scheduled",
	"created": "created", "pending": "pending", "running": "running", "failed": "failed", "canceled": "canceled", "canceling": "canceled", "skipped": "skipped",
}

func (r *request) status(m *publish.MergeRequest, v verdict) string {
	parts := []string{v.ended}
	if v.ended == stillOpen {
		parts[0] = "ready for review"
		if m.IsDraft() {
			parts[0] = "draft"
		}
	}
	if m != nil {
		if p := m.Pipeline; r.counts(m, p) {
			parts = append(parts, "pipeline "+orElse(pipelines[p.Status], code(p.Status)))
		}
		parts = append(parts, count(m.UserNotesCount, "comment"))
	}
	text := fmt.Sprintf("Merge request %s: %s.", r.name(), strings.Join(parts, ", "))
	if v.line != "" {
		text += "\n" + v.line
	}
	switch by := code("@" + r.Asking); {
	case r.Asking == "":
	case r.Answered:
		text += "\nReplied to a GitLab comment by " + by + "."
	default:
		text += "\nA GitLab comment by " + by + " asked for a change; working on it."
	}
	return text
}

func count(n int, what string) string {
	if n == 1 {
		return "1 " + what
	}
	return fmt.Sprintf("%d %ss", n, what)
}
