package follow

import (
	"cmp"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"lumi/internal/coding/publish"
	"lumi/internal/gitlabapi"
	"lumi/internal/redact"
	"lumi/internal/render"
)

var (
	address  = regexp.MustCompile(`^https://[^\s<>()\[\]"\\]+$`)
	markdown = regexp.MustCompile("[\\\\`*_~\\[\\]#|]")
	tokens   = regexp.MustCompile("^(?:\\[((?:[^\\\\\\]]|\\\\.)*)\\]\\((https://[^()]*)\\)|\\\\([\\\\`*_~\\[\\]#|])|`[^`]*`|\\*\\*)")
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

func slack(text string) string {
	var out strings.Builder
	for text != "" {
		switch token := tokens.FindStringSubmatch(text); {
		case token == nil:
			n := 1 + strings.IndexAny(text[1:]+"`", "`\\[*_")
			out.WriteString(text[:n])
			text = text[n:]
			continue
		case token[2] != "":
			out.WriteString("<" + render.Escape(token[2]) + "|" + slack(token[1]) + ">")
			text = text[len(token[0]):]
		case token[3] != "":
			if !strings.Contains("*~`", token[3]) && (token[3] != "_" || insideWord(out.String(), text[len(token[0]):])) {
				out.WriteString(token[3])
			}
			text = text[len(token[0]):]
		case token[0] == "**":
			out.WriteString("*")
			text = text[2:]
		default:
			out.WriteString(token[0])
			text = text[len(token[0]):]
		}
	}
	return out.String()
}

func insideWord(before, after string) bool {
	for strings.HasPrefix(after, `\_`) {
		after = after[2:]
	}
	last, _ := utf8.DecodeLastRuneInString(strings.TrimRight(before, "_"))
	next, _ := utf8.DecodeRuneInString(after)
	word := func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
	return word(last) && word(next)
}

func short(commit string) string { return code(commit[:min(len(commit), 8)]) }

func pipeline(p *gitlabapi.Pipeline) string { return link(fmt.Sprintf("pipeline %d", p.ID), p.WebURL) }

var pipelines = map[string]string{
	"success": "passed", "manual": "waiting for a manual job", "waiting_for_resource": "waiting for a resource", "preparing": "preparing", "scheduled": "scheduled",
	"created": "created", "pending": "pending", "running": "running", "failed": "failed", "canceled": "canceled", "canceling": "canceled", "skipped": "skipped",
}

func (r *request) state(m *publish.MergeRequest, v verdict) state {
	parts := []string{v.ended}
	if v.ended == stillOpen {
		parts[0] = "ready for review"
		if m.IsDraft() {
			parts[0] = "draft"
		}
	}
	if m != nil {
		if p := m.Pipeline; p != nil {
			parts = append(parts, "pipeline "+cmp.Or(pipelines[p.Status], code(p.Status)))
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
	return state{Text: text, Ready: v.ended == stillOpen && r.Draft == publish.DraftBegun}
}

func count(n int, what string) string {
	if n == 1 {
		return "1 " + what
	}
	return fmt.Sprintf("%d %ss", n, what)
}
