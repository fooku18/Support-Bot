package render

import (
	"regexp"
	"strings"
)

const (
	mostRows       = 100
	mostColumns    = 20
	mostTableChars = 10_000
)

var (
	divider     = regexp.MustCompile(`^:?-+:?$`)
	longDivider = regexp.MustCompile(`^:?-{3,}:?$`)
	lineBreak   = regexp.MustCompile(`(?i)^<br\s*/?>`)
	link        = regexp.MustCompile(`^\[([^\]]+)\]\((https?://[^\s()]+)\)`)
)

type table struct {
	width  int
	rows   [][]string
	source string
}

func readTable(lines []string) (table, int) {
	header := cells(lines[0])
	if header == nil || len(lines) < 2 || !isDivider(cells(lines[1]), len(header), divider) {
		return table{}, 0
	}
	t := table{width: len(header), rows: [][]string{texts(header)}}
	n := 2
	for ; n < len(lines) && !opening.MatchString(lines[n]); n++ {
		row := cells(lines[n])
		if row == nil {
			break
		}
		if isDivider(row, t.width, longDivider) {
			continue
		}
		if len(row) > t.width {
			row = append(row[:t.width-1:t.width-1], strings.Join(row[t.width-1:], "|"))
		}
		t.rows = append(t.rows, texts(row))
	}
	t.source = strings.Join(lines[:n], "\n")
	return t, n
}

func isDivider(row []string, width int, shape *regexp.Regexp) bool {
	for _, c := range row {
		if !shape.MatchString(strings.TrimSpace(c)) {
			return false
		}
	}
	return len(row) == width
}

func (t table) chars() int {
	n := 0
	for _, row := range t.rows {
		for _, c := range row {
			n += size(c)
		}
	}
	return n
}

func (t table) fits() bool {
	return t.width <= mostColumns && len(t.rows) <= mostRows && t.chars() <= mostTableChars
}

func (t table) list() string {
	if t.chars()+2*(t.width-1)*len(t.rows)+3*(len(t.rows)-1) >= size(t.source) {
		return t.source
	}
	out := make([]string, len(t.rows))
	for i, row := range t.rows {
		out[i] = strings.Join(row, ", ") + strings.Repeat(", ", t.width-len(row))
		if i > 0 {
			out[i] = "- " + out[i]
		}
	}
	return strings.Join(out, "\n")
}

func (t table) block() Block {
	settings, rows := make([]any, t.width), make([]any, len(t.rows))
	for i := range settings {
		settings[i] = Block{"is_wrapped": true}
	}
	for i, row := range t.rows {
		out := make([]any, t.width)
		for c := range out {
			out[c] = Block{"type": "rich_text", "elements": []any{}}
			if c < len(row) && row[c] != "" {
				out[c] = cell(row[c])
			}
		}
		rows[i] = out
	}
	return Block{"type": "table", "column_settings": settings, "rows": rows}
}

func cells(line string) []string {
	if !strings.Contains(line, "|") || strings.HasPrefix(line, "    ") || strings.HasPrefix(line, "\t") {
		return nil
	}
	line = strings.TrimSpace(line)
	var out []string
	start := 0
	for i := 0; i < len(line); {
		escaped := i > 0 && line[i-1] == '\\'
		switch {
		case line[i] == '`' && !escaped:
			i += code(line[i:])
		case line[i] == '|' && !escaped:
			out = append(out, line[start:i])
			start = i + 1
			i++
		default:
			i++
		}
	}
	if out == nil {
		return nil
	}
	out = append(out, line[start:])
	if out[0] == "" {
		out = out[1:]
	}
	if n := len(out); n > 0 && out[n-1] == "" {
		out = out[:n-1]
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func ticks(text string) int { return len(text) - len(strings.TrimLeft(text, "`")) }

func code(text string) int {
	n := ticks(text)
	for i := n; i < len(text); {
		if text[i] != '`' {
			i++
			continue
		}
		run := ticks(text[i:])
		i += run
		if run == n {
			return i
		}
	}
	return n
}

func texts(row []string) []string {
	out := make([]string, len(row))
	for i, c := range row {
		out[i] = cellText(strings.ReplaceAll(strings.TrimSpace(c), `\|`, "|"))
	}
	return out
}

func cellText(source string) string {
	var b strings.Builder
	for i := 0; i < len(source); {
		n := 1
		if source[i] == '`' {
			n = code(source[i:])
		} else if m := lineBreak.FindString(source[i:]); m != "" {
			b.WriteByte('\n')
			i += len(m)
			continue
		}
		b.WriteString(source[i : i+n])
		i += n
	}
	return b.String()
}

func cell(source string) Block {
	elements := inline(source, false)
	if len(elements) == 1 {
		if e := elements[0].(Block); e["type"] == "text" && e["style"] == nil {
			return Block{"type": "raw_text", "text": source}
		}
	}
	return Block{"type": "rich_text", "elements": []any{Block{"type": "rich_text_section", "elements": elements}}}
}

func inline(source string, bold bool) []any {
	var out []any
	start := 0
	put := func(kind, text, url string, isCode bool) {
		if text == "" {
			return
		}
		e, style := Block{"type": kind, "text": text}, Block{}
		if bold {
			style["bold"] = true
		}
		if isCode {
			style["code"] = true
		}
		if len(style) > 0 {
			e["style"] = style
		}
		if url != "" {
			e["url"] = url
		}
		out = append(out, e)
	}
	for i := 0; i < len(source); {
		n := 0
		before := source[start:i]
		switch rest := source[i:]; rest[0] {
		case '[':
			if m := link.FindStringSubmatch(rest); m != nil {
				n = len(m[0])
				put("text", before, "", false)
				put("link", m[1], m[2], false)
			}
		case '`':
			ends, run := code(rest), ticks(rest)
			if ends > 2*run {
				n = ends
				put("text", before, "", false)
				put("text", rest[run:ends-run], "", true)
			} else {
				i += run - 1
			}
		case '*', '_':
			if inner := strong(source, i); inner != "" && !bold {
				n = len(inner) + 4
				put("text", before, "", false)
				out = append(out, inline(inner, true)...)
			}
		}
		if n == 0 {
			i++
			continue
		}
		i += n
		start = i
	}
	put("text", source[start:], "", false)
	return out
}

func strong(source string, at int) string {
	mark := source[at:min(at+2, len(source))]
	inner := source[at+len(mark):]
	if mark != "**" && mark != "__" || inner == "" || isSpace(inner[0]) || (mark == "__" && at > 0 && isWord(source[at-1])) {
		return ""
	}
	for i := 0; i+2 <= len(inner); i++ {
		if inner[i] == '`' {
			i += code(inner[i:]) - 1
		} else if i > 0 && inner[i:i+2] == mark && !isSpace(inner[i-1]) && (mark == "**" || i+2 == len(inner) || !isWord(inner[i+2])) {
			return inner[:i]
		}
	}
	return ""
}

func isSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' }

func isWord(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= 0x80
}
