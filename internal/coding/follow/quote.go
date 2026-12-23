package follow

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"lumi/internal/gitlabapi"
	"lumi/internal/redact"
)

func redactLines(text string) string { return strings.TrimSpace(redact.Text(text)) }

func fenced(text string) string {
	longest := 2
	for _, ticks := range backticks.FindAllString(text, -1) {
		longest = max(longest, len(ticks))
	}
	fence := strings.Repeat("`", longest+1)
	return fence + "text\n" + text + "\n" + fence
}

func upTo(text string, at int) int {
	for at > 0 && at < len(text) && !utf8.RuneStart(text[at]) {
		at--
	}
	return min(max(at, 0), len(text))
}

func bounded(text string, most int) string {
	if len(text) <= most {
		return text
	}
	return text[:upTo(text, most)] + "\n[… cut]"
}

func addressed(body string, at int) string {
	if len(body) <= mostPrompt || at < 0 || at+aroundName <= mostPrompt {
		return bounded(body, mostPrompt)
	}
	room := mostPrompt - commentHead
	from := upTo(body, max(commentHead, min(at-aroundName, len(body)-room)))
	to := upTo(body, from+room)
	text := fmt.Sprintf("%s\n[… %d characters cut]\n%s", body[:upTo(body, commentHead)], from-commentHead, body[from:to])
	if to < len(body) {
		text += "\n[… cut]"
	}
	return text
}

func heading(n gitlabapi.Comment) string {
	where, line := n.Position.Place()
	if where != "" {
		where = " on " + where
		if line > 0 {
			where += fmt.Sprintf(":%d", line)
		}
	}
	return fmt.Sprintf("Note %d by @%s%s:\n", n.ID, n.By().Username, where)
}

func surrounding(notes []gitlabapi.Comment, without int64, most int) string {
	var shown []string
	size, left := 0, 0
	for _, n := range slices.Backward(notes) {
		if n.System || n.ID == without {
			continue
		}
		text := heading(n) + bounded(redactLines(n.Body), mostNote)
		if size += len(text) + 2; left > 0 || size > most {
			left++
			continue
		}
		shown = append(shown, text)
	}
	if left > 0 {
		shown = append(shown, fmt.Sprintf("[%s left out]", count(left, "earlier note")))
	}
	slices.Reverse(shown)
	return strings.Join(shown, "\n\n")
}
