package redact

import (
	"regexp"
	"slices"
	"strings"
)

const (
	escapedContent = `(?:[^"\\\n]|\\[^"\\\n]|\\\\(?:\\[^\n]|[^"\\\n]))*`
	secretWords    = `(?:secret|password|passwd|token|api_?key|access_?key|secret_?key)`
)

var (
	head = regexp.MustCompile(`(?i)\b(?:([a-z0-9_]*[a-z0-9]_+` + secretWords + `)|(` + secretWords + `)|((?:private|job|deploy)-token|(?:proxy-)?authorization))(\\?["'])?([ \t]*:?=[ \t]*|:[ \t]*)`)

	pageToken     = regexp.MustCompile(`(?i)(?:page|next|cursor|sync|continuation)_+token$`)
	placeholder   = regexp.MustCompile(`^(?:\$(?:\{[A-Za-z0-9_.]+\}|\{\{[^{}]*\}\}|\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)|<[^<>]*>|(?i:\[(?:redacted|masked)\]))$`)
	schemeWord    = regexp.MustCompile(`(?i)^(?:basic|bearer|token|digest|negotiate|apikey|geniekey)[ \t]+`)
	escapedQuoted = regexp.MustCompile(`^\\"` + escapedContent + `\\"`)
	escapedRun    = regexp.MustCompile(`^` + escapedContent)
	quotedForms   = []struct {
		whole       *regexp.Regexp
		open, close string
	}{
		{regexp.MustCompile(`^"(?s:[^"\\]|\\.)*"$`), `"`, `"`},
		{regexp.MustCompile(`^\\"` + escapedContent + `\\"$`), `\"`, `\"`},
		{regexp.MustCompile(`^\$'(?s:[^'\\]|\\.)*'$`), `$'`, `'`},
		{regexp.MustCompile(`^'(?:[^']|'')*'$`), `'`, `'`},
	}
)

func names(value string) bool { return value == "" || placeholder.MatchString(value) }

func hide(value string) string {
	open, inner, end := "", value, ""
	for _, form := range quotedForms {
		if form.whole.MatchString(value) {
			open, inner, end = form.open, value[len(form.open):len(value)-len(form.close)], form.close
			break
		}
	}
	if names(strings.TrimSpace(inner)) || names(schemeWord.ReplaceAllLiteralString(strings.TrimSpace(inner), "")) {
		return value
	}
	return open + Mark + end
}

type assignment struct {
	name          string
	bare          bool
	authorization bool
	header        bool
	equals        bool
	enclosing     string
	query         bool
}

func assignments(text string) string {
	var out strings.Builder
	copied, from := 0, 0
	for {
		m := head.FindStringSubmatchIndex(text[from:])
		if m == nil {
			out.WriteString(text[copied:])
			return out.String()
		}
		group := func(n int) string {
			if m[2*n] < 0 {
				return ""
			}
			return text[from+m[2*n] : from+m[2*n+1]]
		}
		at, start := from+m[0], from+m[1]
		a := assignment{
			name:          group(1) + group(2) + group(3),
			bare:          group(2) != "",
			header:        group(3) != "",
			authorization: strings.HasSuffix(strings.ToLower(group(3)), "authorization"),
			equals:        strings.Contains(group(5), "="),
			query:         at > 0 && (text[at-1] == '?' || text[at-1] == '&' && (at < 2 || text[at-2] != '&')),
		}
		if group(4) == "" {
			a.enclosing = enclosing(text[:at])
		}
		end := a.end(text, start)
		if end < 0 {
			from = start
			continue
		}
		out.WriteString(text[copied:start])
		out.WriteString(hide(text[start:end]))
		copied, from = end, end
	}
}

func enclosing(before string) string {
	for _, quote := range []string{`\"`, `"`, `'`} {
		if strings.HasSuffix(before, quote) {
			return quote
		}
	}
	return ""
}

func (a assignment) end(text string, start int) int {
	rest := text[start:]
	quoted := strings.HasPrefix(rest, `"`) || strings.HasPrefix(rest, `\"`) || strings.HasPrefix(rest, `'`)
	switch {
	case pageToken.MatchString(a.name), a.equals && strings.HasPrefix(rest, "="):
		return -1
	case a.enclosing != "" && (a.equals || a.header):
		return enclosedEnd(text, start, a.enclosing)
	case a.authorization:
		if quoted {
			end := quotedEnd(text, start)
			after := strings.TrimLeft(text[end:], " \t")
			if after == "" || strings.ContainsRune(",;)}]\r\n", rune(after[0])) {
				return end
			}
		}
		end := lineEnd(text, start)
		if prose(text[start:end]) {
			return -1
		}
		return end
	case a.equals && a.query && !quoted:
		if i := strings.IndexAny(rest, "& \t\r\n\"'#"); i >= 0 {
			return start + i
		}
		return len(text)
	case a.equals:
		return wordEnd(text, start)
	case a.bare:
		return -1
	case quoted:
		return quotedEnd(text, start)
	case a.header:
		return wordEnd(text, start)
	}
	if end := wordEnd(text, start); looksRandom(text[start:end]) {
		return end
	}
	return -1
}

func prose(value string) bool {
	return len(strings.Fields(value)) > 2 && !schemeWord.MatchString(value) && !slices.ContainsFunc(strings.Fields(value), looksRandom)
}

func lineEnd(text string, from int) int {
	i := strings.IndexByte(text[from:], '\n')
	if i < 0 {
		return len(text)
	}
	if i > 0 && text[from+i-1] == '\r' {
		i--
	}
	return from + i
}

func closing(text string, from int, quote byte, escapes bool) int {
	for i := from; i < len(text) && text[i] != '\n'; i++ {
		switch {
		case escapes && text[i] == '\\':
			i++
		case text[i] == quote:
			return i
		}
	}
	return -1
}

func wordEnd(text string, start int) int {
	i := start
	for i < len(text) && !strings.ContainsRune(" \t\r\n;&|<>)", rune(text[i])) {
		rest := text[i:]
		end := -1
		switch {
		case strings.HasPrefix(rest, `\"`):
			end = i + len(escapedQuoted.FindString(rest)) - 1
		case rest[0] == '\\':
			i = min(i+2, len(text))
			continue
		case rest[0] == '\'':
			end = closing(text, i+1, '\'', false)
		case rest[0] == '"':
			end = closing(text, i+1, '"', true)
		case strings.HasPrefix(rest, "$'"):
			end = closing(text, i+2, '\'', true)
		case strings.HasPrefix(rest, "${{"):
			end = i + strings.Index(rest, "}}") + 1
		case strings.HasPrefix(rest, "${"):
			end = closing(text, i+2, '}', false)
		case strings.HasPrefix(rest, "$("):
			end = closing(text, i+2, ')', false)
		default:
			i++
			continue
		}
		if end < i+1 {
			return lineEnd(text, i)
		}
		i = end + 1
	}
	return i
}

func quotedEnd(text string, start int) int {
	switch rest := text[start:]; {
	case strings.HasPrefix(rest, `\"`):
		if whole := escapedQuoted.FindString(rest); whole != "" {
			return start + len(whole)
		}
	case rest[0] == '"':
		if end := closing(text, start+1, '"', true); end >= 0 {
			return end + 1
		}
	default:
		if end := enclosedEnd(text, start+1, "'"); end < len(text) && text[end] == '\'' {
			return end + 1
		}
	}
	return lineEnd(text, start)
}

func enclosedEnd(text string, start int, quote string) int {
	if quote == `\"` {
		end := start + len(escapedRun.FindString(text[start:]))
		if strings.HasPrefix(text[end:], quote) {
			return end
		}
		return lineEnd(text, start)
	}
	for i := start; i < len(text) && text[i] != '\n'; i++ {
		switch {
		case quote == `"` && text[i] == '\\':
			i++
		case text[i] != quote[0]:
		case quote == "'" && strings.HasPrefix(text[i+1:], "'"):
			i++
		default:
			return i
		}
	}
	return lineEnd(text, start)
}
