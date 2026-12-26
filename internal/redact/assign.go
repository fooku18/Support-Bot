package redact

import (
	"regexp"
	"slices"
	"strings"
)

const (
	escapedContent = `(?:[^"\\\n]|\\[^"\\\n]|\\\\(?:\\[^\n]|[^"\\\n]))*`
	plainSecret    = `password|passwd|passphrase|(?:api|app|application|access|secret|private|encryption|signing)[_-]?key`
	secretWord     = `(?:secret|token|` + plainSecret + `)`
	secretName     = `(?:[a-z0-9_-]*[a-z0-9][_-]*` + secretWord + `|(?-i:[A-Z0-9_]*_(?:PASS|PWD)))`
	headerName     = `(?:(?:private|job|deploy)-token|(?:proxy-)?authorization)`
	quote          = `\\{0,7}["']`
	schemes        = `(?:basic|bearer|token|digest|negotiate|apikey|geniekey)`
	farthest       = 300
	path           = `[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\??\.|::|->)[A-Za-z_$][A-Za-z0-9_$]*)`
)

var secretHints = []string{"secret", "token", "passw", "passphrase", "key", "authorization", "_pass", "_pwd"}

var (
	head = regexp.MustCompile(`(?i)(?:^|[^a-z0-9]|\\[nrt]|%[0-9a-f]{2})(?:` +
		`(?:(` + headerName + `)|(` + secretName + `)|(` + secretWord + `))(` + quote + `)?(?:\][ \t]*)?([ \t]*:[ \t]*[a-z_][a-z0-9_.<>|\[\]]*[ \t]+=[ \t]+|[ \t]*[:?+]?=>?[ \t]*|:[ \t]*|%3d)|` +
		`(?:name|key|variable)(?:` + quote + `)?[ \t]*[:=][ \t]*(?:` + quote + `)?(?:` + secretName + `|` + secretWord + `)(?:` + quote + `)?,?\s*(?:` + quote + `)?value(?:` + quote + `)?[ \t]*[:=][ \t]*)`)

	pageToken     = regexp.MustCompile(`(?i)(?:page|next|cursor|sync|continuation)[_-]*token$`)
	placeholder   = regexp.MustCompile(`^(?:\$(?:\{[A-Za-z0-9_.]+(?::?\?[^{}]*|:?-)?\}|\{\{[^{}]*\}\}|\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*|[0-9@*])|<[^<>]*>|\{\{[^{}]*\}\}|\{[A-Za-z_][A-Za-z0-9_.]*\}|%[A-Za-z_][A-Za-z0-9_]*%|\*+|[xX]{3,}|\.{3}|(?i:\[(?:redacted|masked|secret-[0-9a-f]{10})\]|true|false|null|nil|none|undefined|str|string|required|optional))$`)
	schemeWord    = regexp.MustCompile(`(?i)^` + schemes + `(?:[ \t]+|$)`)
	schemeOfName  = regexp.MustCompile("^(?:f?[\"'`])?(?i:" + schemes + "[ \t]+)?(?:\\$\\{(?:[^:}]|:[^-=])*\\}|\\$[A-Za-z_(]|<[^<>\n]*>)|^f[\"'](?i:" + schemes + "[ \t]+)?\\{")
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
		{regexp.MustCompile("^`[^`]*`$"), "`", "`"},
	}

	expression = regexp.MustCompile(`^(?:(?:await|new|async|function|lambda|not|typeof)[ \t]|[({]|<-|\\[sSwWdDb]|[0-9][0-9_.]{0,5}(?:[;,)}\]\s]|$)|` + path + `*[(\[]|[&*]?` + path + `+!?(?:[;,)}\]\s]|$)|` +
		`[A-Za-z_$]+(?:[;,)}\]]|[ \t]+(?:\}|[=!]==?|\?\?|\?[ \t]|\|\||&&))|/\^)`)
	tight     = regexp.MustCompile(`^(?:` + path + `*[(\[]|` + path + `+[),])`)
	deepQuote = regexp.MustCompile(`^\\{2,}["']`)
	firstWord = regexp.MustCompile(`^[A-Za-z0-9_$.]*`)
	literal   = regexp.MustCompile("[\"'`]([^\"'`\\s]{12,})[\"'`]")
	wordStop  = regexp.MustCompile("^(?:[;&|<>),}]+(?:[\\s\"'`;,.)}\\]\\\\]|$)|&[A-Za-z0-9_.-]+=|&&|\\|\\||</?[A-Za-z][^<>\\s]*>)")
	envName   = regexp.MustCompile(`^[A-Z0-9_]+$`)
	lineRest  = regexp.MustCompile(`^[ \t]*(?:#|\r?\n|$)`)
)

func unquote(value string) (open, inner, end string) {
	if deep := deepQuote.FindString(value); deep != "" && len(value) >= 2*len(deep) && strings.HasSuffix(value, deep) {
		return deep, value[len(deep) : len(value)-len(deep)], deep
	}
	for _, form := range quotedForms {
		if form.whole.MatchString(value) {
			return form.open, value[len(form.open) : len(value)-len(form.close)], form.close
		}
	}
	return "", value, ""
}

func names(value string) bool { return value == "" || placeholder.MatchString(value) }

func (h hiding) hide(value string) string {
	open, inner, end := unquote(value)
	plain := strings.TrimSpace(inner)
	if names(plain) || names(schemeWord.ReplaceAllLiteralString(plain, "")) || open == "`" && strings.ContainsAny(plain, " ${") {
		return value
	}
	return open + h.secret(inner) + end
}

type assignment struct {
	name          string
	bare          bool
	authorization bool
	header        bool
	equals        bool
	pair          bool
	expansion     bool
	empty         bool
	enclosing     string
	query         bool
	shell         bool
	tight         bool
}

func (h hiding) assignments(text string) string {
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
		start, separator := from+m[1], group(5)
		a := assignment{
			name:          group(1) + group(2) + group(3),
			bare:          group(3) != "",
			header:        group(1) != "",
			authorization: strings.HasSuffix(strings.ToLower(group(1)), "authorization"),
			equals:        strings.Contains(separator, "=") && !strings.Contains(separator, "=>") || strings.EqualFold(separator, "%3d"),
			pair:          separator == "",
			query:         strings.EqualFold(separator, "%3d"),
		}
		a.tight = separator == "="
		a.shell = a.tight && envName.MatchString(a.name)
		if !a.pair {
			at := from + max(m[2], m[4], m[6])
			a.query = a.query || at > 0 && (text[at-1] == '?' || text[at-1] == '&' && (at < 2 || text[at-2] != '&'))
			a.expansion = strings.HasSuffix(text[:at], "${")
			a.empty = strings.HasSuffix(text[:at], "`") && strings.HasPrefix(text[start:], "`")
			if group(4) == "" {
				a.enclosing = enclosing(text[:at])
			}
		}
		end := a.end(text, start)
		if end < 0 {
			from = start
			continue
		}
		out.WriteString(text[copied:start])
		out.WriteString(h.hide(text[start:end]))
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
	quoted := rest != "" && strings.ContainsRune("\"'`", rune(rest[0])) || strings.HasPrefix(rest, `\"`) || deepQuote.MatchString(rest)
	refers := refers(text, start, a.tight)
	switch {
	case a.pair:
		if quoted {
			return quotedEnd(text, start)
		}
		end := wordEnd(text, start)
		if refers && !lineRest.MatchString(text[end:]) {
			return -1
		}
		return end
	case a.expansion:
		if value, _, closed := strings.Cut(ahead(text, start), "}"); closed && value != "" && looksRandom(value[1:]) {
			return start + len(value)
		}
		return -1
	case a.empty, pageToken.MatchString(a.name), a.equals && strings.HasPrefix(rest, "="):
		return -1
	case a.enclosing != "":
		end := enclosedEnd(text, start, a.enclosing)
		if a.equals || a.header || looksRandom(text[start:end]) {
			return end
		}
		return -1
	case a.authorization:
		return authorizationEnd(text, start, quoted)
	case a.query && !quoted:
		if i := strings.IndexAny(strings.ReplaceAll(rest, "%26", "&&&"), "& \t\r\n\"'#`<>"); i >= 0 {
			return start + i
		}
		return len(text)
	case a.equals:
		if !quoted && !a.shell && refers {
			return literalEnd(text, start)
		}
		return wordEnd(text, start)
	case quoted:
		end := quotedEnd(text, start)
		_, inner, _ := unquote(text[start:end])
		if a.bare && !looksRandom(inner) && (len(inner) < 6 || strings.ContainsAny(inner, " \t") || !digit.MatchString(inner)) {
			return -1
		}
		return end
	case refers:
		return literalEnd(text, start)
	}
	end := wordEnd(text, start)
	guessed := strings.HasPrefix(strings.ToLower(a.name), "passw") && end-start >= 6 && digit.MatchString(text[start:end])
	if a.header || looksRandom(text[start:end]) || (guessed || envName.MatchString(a.name)) && lineRest.MatchString(text[end:]) {
		return end
	}
	return -1
}

func authorizationEnd(text string, start int, quoted bool) int {
	if schemeOfName.MatchString(ahead(text, start)) {
		return -1
	}
	end := lineEnd(text, start)
	if quoted {
		part := quotedEnd(text, start)
		after := strings.TrimLeft(text[part:], " \t")
		_, inner, _ := unquote(text[start:part])
		added, _, _ := strings.Cut(strings.NewReplacer("}", ",", ")", ",").Replace(text[part:end]), ",")
		joined := after != "" && strings.ContainsRune("+.", rune(after[0])) && !strings.ContainsAny(added, "\"'`")
		if after == "" || strings.ContainsRune(",;)}]\r\n", rune(after[0])) || joined && schemeWord.ReplaceAllLiteralString(inner, "") == "" {
			return part
		}
	}
	if i := strings.IndexByte(text[start:end], '`'); i >= 0 && !quoted {
		end = start + i
	}
	if end-start <= farthest && prose(text[start:end]) || refers(text, start, false) {
		return literalEnd(text, start)
	}
	return end
}

func prose(value string) bool {
	return len(strings.Fields(value)) > 2 && !schemeWord.MatchString(value) && !slices.ContainsFunc(strings.Fields(value), looksRandom)
}

func ahead(text string, start int) string {
	near := text[start:min(len(text), start+farthest)]
	return near[:lineEnd(near, 0)]
}

func refers(text string, start int, unspaced bool) bool {
	line := ahead(text, start)
	first := firstWord.FindString(line)
	if unspaced && !tight.MatchString(line) {
		return false
	}
	return expression.MatchString(line) && !(len(first) >= 8 && digit.MatchString(first))
}

func literalEnd(text string, start int) int {
	for _, m := range literal.FindAllStringSubmatch(ahead(text, start), -1) {
		if looksRandom(m[1]) {
			return lineEnd(text, start)
		}
	}
	return -1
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
	for i < len(text) && !strings.ContainsRune(" \t\r\n`", rune(text[i])) {
		rest := text[i:]
		if strings.ContainsRune(";&|<>),}]", rune(rest[0])) && wordStop.MatchString(rest) {
			return i
		}
		end := -1
		switch {
		case strings.HasPrefix(rest, `\"`):
			end = i + len(escapedQuoted.FindString(rest)) - 1
		case rest[0] == '\\':
			i = min(i+2, len(text))
			continue
		case rest[0] == '<' && i == start && closing(text, i, '>', false) > 0:
			end = closing(text, i, '>', false)
		case strings.HasPrefix(rest, "{{") && i == start && strings.Contains(ahead(text, i), "}}"):
			end = i + strings.Index(rest, "}}") + 1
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
	case deepQuote.MatchString(rest):
		open := deepQuote.FindString(rest)
		if i := strings.Index(rest[len(open):], open); i >= 0 {
			return start + i + 2*len(open)
		}
	case strings.HasPrefix(rest, `\"`):
		if whole := escapedQuoted.FindString(rest); whole != "" {
			return start + len(whole)
		}
	case rest[0] == '"':
		if end := closing(text, start+1, '"', true); end >= 0 {
			return end + 1
		}
	default:
		if end := enclosedEnd(text, start+1, rest[:1]); end < len(text) && text[end] == rest[0] {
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
