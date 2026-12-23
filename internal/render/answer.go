package render

import (
	"encoding/json"
	"regexp"
	"strings"
)

const (
	mostMarkdown     = 12_000
	mostNotification = 3_900
	mostBeginning    = 3_000
	AnswerFile       = "answer.md"
	AnswerAttached   = "This answer is longer than one Slack message. The full answer is attached above as `" + AnswerFile + "`. A preview follows."
	AnswerNotShown   = "This answer is longer than one Slack message, and the file with the full answer could not be attached. A preview follows. Ask in this thread for the rest."
	answerCut        = "This answer is longer than one Slack message. Its end is cut off.\n\n"
)

var (
	opening   = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")
	closing   = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})[ \t]*$")
	broadcast = regexp.MustCompile(`(?i)<!\s*(here|channel|everyone|group|subteam)((?:[\s|^\\][^<>]*)?)>`)
)

type Shown struct {
	Text   string
	Blocks []any
}

type part struct {
	text   string
	native Block
	kind   string
}

const (
	kindText  = "text"
	kindTable = "table"
	kindChart = "chart"
)

func Show(markdown string) []Shown {
	parts := split(quiet(strings.ReplaceAll(markdown, "\r\n", "\n")))
	var forms []Shown
	simple := make([]part, len(parts))
	native := false
	for i, p := range parts {
		simple[i] = part{kind: kindText, text: p.text}
		if p.kind == kindChart {
			simple[i].text = chartNotShown
		}
		native = native || p.native != nil
	}
	if native {
		forms = append(forms, form(parts))
	}
	simple = merge(simple)
	return append(forms, form(simple), Shown{Text: joined(simple)})
}

func form(parts []part) Shown {
	var blocks []any
	for _, p := range parts {
		if p.native != nil {
			blocks = append(blocks, p.native)
		} else {
			blocks = append(blocks, Markdown(quiet(p.text)))
		}
	}
	return Shown{Text: notification(joined(parts)), Blocks: blocks}
}

func joined(parts []part) string {
	texts := make([]string, len(parts))
	for i, p := range parts {
		texts[i] = p.text
	}
	return quiet(strings.Join(texts, "\n\n"))
}

func notification(text string) string {
	if size(text) <= mostNotification {
		return text
	}
	const more = " …"
	room := mostNotification - size(more)
	out := Head(text, room)
	if i := strings.LastIndexByte(out, '\n'); i >= 0 && size(out[:i]) >= room/2 {
		out = out[:i]
	}
	return strings.TrimRight(out, " \t\n") + more
}

func quiet(text string) string {
	for {
		next := broadcast.ReplaceAllStringFunc(text, func(token string) string {
			m := broadcast.FindStringSubmatch(token)
			id, label, _ := strings.Cut(m[2], "|")
			switch name, label := strings.ToLower(m[1]), strings.TrimSpace(label); {
			case name != "subteam":
				return "@" + name
			case label != "":
				return label
			default:
				return "the group " + strings.Trim(id, "^\\ ")
			}
		})
		if next == text {
			return text
		}
		text = next
	}
}

func merge(parts []part) []part {
	var out []part
	for _, p := range parts {
		if n := len(out); n > 0 && p.kind == kindText && out[n-1].kind == kindText {
			out[n-1].text += "\n\n" + p.text
			continue
		}
		out = append(out, p)
	}
	return out
}

func split(text string) []part {
	lines := strings.Split(text, "\n")
	var parts []part
	var pending []string
	changed := false
	flush := func() {
		if t := strings.TrimRight(strings.Join(dropBlank(pending), "\n"), " \t\n"); t != "" {
			parts = append(parts, part{kind: kindText, text: t})
		}
		pending = nil
	}
	charts, tables := 0, 0
	for i := 0; i < len(lines); i++ {
		m := opening.FindStringSubmatch(lines[i])
		if m == nil {
			t, n := readTable(lines[i:])
			if n == 0 {
				pending = append(pending, lines[i])
				continue
			}
			flush()
			p := part{kind: kindText, text: t.list()}
			if tables == 0 && t.fits() {
				tables++
				p.kind, p.native = kindTable, t.block()
			}
			changed = changed || p.text != t.source || p.native != nil
			parts = append(parts, p)
			i += n - 1
			continue
		}
		end := closes(lines, i, m[1])
		if end < 0 {
			pending = append(pending, lines[i:]...)
			break
		}
		if m[1] != "```" || strings.TrimSpace(m[2]) != "chart" {
			pending = append(pending, lines[i:end+1]...)
			i = end
			continue
		}
		flush()
		changed = true
		var spec ChartSpec
		err := json.Unmarshal([]byte(strings.Join(lines[i+1:end], "\n")), &spec)
		block, invalid := spec.Block()
		if err != nil || invalid != nil || charts == MostCharts {
			pending = append(pending, chartNotShown, "")
		} else {
			charts++
			parts = append(parts, part{kind: kindChart, native: block, text: "[Chart: " + spec.Title + "]"})
		}
		i = end
	}
	if !changed {
		return []part{{kind: kindText, text: text}}
	}
	flush()
	return merge(parts)
}

func dropBlank(lines []string) []string {
	for len(lines) > 0 && strings.TrimSpace(lines[0]) == "" {
		lines = lines[1:]
	}
	return lines
}

func closes(lines []string, from int, marker string) int {
	for i := from + 1; i < len(lines); i++ {
		if m := closing.FindStringSubmatch(lines[i]); m != nil && m[1][0] == marker[0] && len(m[1]) >= len(marker) {
			return i
		}
	}
	return -1
}

type mark struct{ at, size int }

func Beginning(answer string) (string, bool) {
	if size(answer) <= mostMarkdown {
		return answer, false
	}
	return beginning(answer, mostBeginning), true
}

func Shorten(answer string) string {
	if size(answer) <= mostMarkdown {
		return answer
	}
	return answerCut + beginning(answer, mostMarkdown-size(answerCut))
}

func beginning(answer string, most int) string {
	var fence, reopened string
	var paragraph, line, inside, now mark
	for text := range strings.Lines(answer) {
		body := strings.TrimSuffix(text, "\n")
		end := mark{now.at + len(body), now.size + size(body)}
		if end.size > most {
			break
		}
		if m := opening.FindStringSubmatch(body); m != nil {
			if fence == "" {
				fence = m[1]
			} else if m[1][0] == fence[0] && len(m[1]) >= len(fence) {
				fence = ""
			}
		}
		if fence == "" {
			if strings.TrimSpace(body) == "" {
				paragraph = now
			}
			line = end
		} else if end.size+len(fence)+1 <= most {
			inside, reopened = end, fence
		}
		now = mark{now.at + len(text), now.size + size(text)}
	}
	cut := func(m mark) string { return strings.TrimRight(answer[:m.at], " \t\n") }
	half := most / 2
	switch {
	case paragraph.size >= half:
		return cut(paragraph)
	case line.size >= half:
		return cut(line)
	case inside.size >= half:
		return cut(inside) + "\n" + reopened
	case max(paragraph.at, line.at) > 0:
		return cut(mark{at: max(paragraph.at, line.at)})
	}
	if fence != "" {
		end := "\n" + fence
		return Head(answer, most-size(end)) + end
	}
	return Head(answer, most)
}
