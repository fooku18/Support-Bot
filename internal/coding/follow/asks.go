package follow

import (
	"regexp"
	"strings"
)

var (
	userName  = regexp.MustCompile(`^[A-Za-z0-9_.+-]+$`)
	quoteMark = regexp.MustCompile(`^ {0,3}> ?`)
	itemMark  = regexp.MustCompile(`^( {0,3}(?:[-+*]|[0-9]{1,9}[.)]))( {1,4})(?:[^ ]|$)`)
	fenceMark = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")
	backticks = regexp.MustCompile("`+")
	paragraph = regexp.MustCompile(`\n[ \t\r]*\n`)
)

type container struct {
	quote  bool
	indent int
}

func blank(text string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' {
			return r
		}
		return ' '
	}, text)
}

func opened(line string) (in []container, rest string) {
	for rest = line; ; {
		if m := quoteMark.FindString(rest); m != "" {
			in, rest = append(in, container{quote: true}), rest[len(m):]
			continue
		}
		m := itemMark.FindStringSubmatch(rest)
		if m == nil {
			return in, rest
		}
		n := len(m[1]) + len(m[2])
		in, rest = append(in, container{indent: n}), rest[n:]
	}
}

func inside(line string, in []container) (rest string, still bool) {
	rest = line
	for _, c := range in {
		switch {
		case c.quote:
			m := quoteMark.FindString(rest)
			if m == "" {
				return "", false
			}
			rest = rest[len(m):]
		case strings.TrimSpace(rest) == "":
		case !strings.HasPrefix(rest, strings.Repeat(" ", c.indent)):
			return "", false
		default:
			rest = rest[c.indent:]
		}
	}
	return rest, true
}

func prose(body string) string {
	lines := strings.Split(body, "\n")
	fence, in := "", []container(nil)
	for i, line := range lines {
		if fence != "" {
			rest, still := inside(line, in)
			if still {
				if m := fenceMark.FindStringSubmatch(rest); m != nil && strings.HasPrefix(m[1], fence) && strings.TrimSpace(m[2]) == "" {
					fence = ""
				}
				lines[i] = blank(line)
				continue
			}
			fence = ""
		}
		containers, rest := opened(line)
		m := fenceMark.FindStringSubmatch(rest)
		if m != nil && !(m[1][0] == '`' && strings.Contains(m[2], "`")) {
			fence, in = m[1], containers
			lines[i] = blank(line)
		}
	}
	return withoutSpans(strings.Join(lines, "\n"))
}

func withoutSpans(text string) string {
	var out strings.Builder
	at := 0
	for _, end := range append(paragraph.FindAllStringIndex(text, -1), []int{len(text), len(text)}) {
		if end[0] < at {
			continue
		}
		out.WriteString(spansBlanked(text[at:end[0]]))
		out.WriteString(text[end[0]:end[1]])
		at = end[1]
	}
	return out.String()
}

func spansBlanked(text string) string {
	runs := backticks.FindAllStringIndex(text, -1)
	next, last := make([]int, len(runs)), map[int]int{}
	for i := len(runs) - 1; i >= 0; i-- {
		size := runs[i][1] - runs[i][0]
		next[i] = last[size]
		last[size] = i
	}
	var out strings.Builder
	at := 0
	for i := 0; i < len(runs); i++ {
		if next[i] <= i {
			continue
		}
		end := runs[next[i]][1]
		out.WriteString(text[at:runs[i][0]] + blank(text[runs[i][0]:end]))
		at, i = end, next[i]
	}
	return out.String() + text[at:]
}

func asksIn(body, username string) int {
	if !userName.MatchString(username) {
		return -1
	}
	name := regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])(@` + regexp.QuoteMeta(username) + `)(?:$|[^A-Za-z0-9_+.-]|\.+(?:$|[^A-Za-z0-9_+.-]))`)
	m := name.FindStringSubmatchIndex(prose(body))
	if m == nil {
		return -1
	}
	return m[2]
}
