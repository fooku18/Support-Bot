//go:build linux

package daemon

import (
	"regexp"
	"strings"

	"lumi/internal/sandbox"
)

func globbed(p string) bool { return strings.ContainsAny(p, "*?[{") }

func splitGlob(p string) (base, pattern string) {
	at := strings.IndexAny(p, "*?[{")
	if at < 0 {
		return p, ""
	}
	slash := strings.LastIndexByte(p[:at], '/')
	if slash < 0 {
		return ".", p
	}
	return p[:slash], p[slash+1:]
}

func glob(pattern string) (*regexp.Regexp, error) {
	var b strings.Builder
	b.WriteString("^(?:")
	depth := 0
	for i := 0; i < len(pattern); i++ {
		rest := pattern[i:]
		switch c := pattern[i]; {
		case strings.HasPrefix(rest, "**/"):
			b.WriteString("(?:[^/]+/)*")
			i += 2
		case strings.HasPrefix(rest, "**"):
			b.WriteString(".*")
			i++
		case c == '*':
			b.WriteString("[^/]*")
		case c == '?':
			b.WriteString("[^/]")
		case c == '[' && strings.IndexByte(rest, ']') > 1:
			end := strings.IndexByte(rest, ']')
			class := strings.ReplaceAll(rest[1:end], `\`, `\\`)
			if class[0] == '!' {
				class = "^" + class[1:]
			}
			b.WriteString("[" + class + "]")
			i += end
		case c == '{' && strings.Contains(rest, "}"):
			b.WriteString("(?:")
			depth++
		case c == '}' && depth > 0:
			b.WriteString(")")
			depth--
		case c == ',' && depth > 0:
			b.WriteString("|")
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString(")$")
	out, err := regexp.Compile(b.String())
	if err != nil {
		return nil, fail(sandbox.Invalid, "the pattern %q is not valid", pattern)
	}
	return out, nil
}
