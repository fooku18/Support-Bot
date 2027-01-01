package plan

import (
	"net/url"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const removed = "\uFFFC"

var (
	marked  = regexp.MustCompile(`<([^<>\n]+)>`)
	address = regexp.MustCompile("(?i)(?:https?|ssh|git)://[^\\s<>|`]+|[\\w.+-]+@[\\w.-]+:[^\\s<>|`]+")
)

type Words struct {
	text  string
	links []string
}

func Typed(text string) (out Words) {
	text, _, _ = strings.Cut(text, ">>>")
	var own []string
	for line := range strings.Lines(text) {
		if !strings.HasPrefix(strings.TrimSpace(line), ">") {
			own = append(own, line)
		}
	}
	text = marked.ReplaceAllStringFunc(strings.Join(own, ""), func(one string) string {
		to, label, _ := strings.Cut(one[1:len(one)-1], "|")
		if strings.ContainsAny(to[:min(len(to), 1)], "@#!") {
			return removed
		}
		if mail, ok := strings.CutPrefix(to, "mailto:"); ok {
			return mail
		}
		_, rest, ok := strings.Cut(to, "://")
		if !ok {
			return one
		}
		out.links = append(out.links, to)
		if label == rest && !strings.Contains(label, "/") {
			return label
		}
		return removed
	})
	out.text = strings.ToLower(address.ReplaceAllStringFunc(text, func(one string) string {
		out.links = append(out.links, one)
		return removed
	}))
	return out
}

func (w Words) Names(host, project string) bool {
	if w.Has(project) {
		return true
	}
	for _, link := range w.links {
		if leads(link, host, project) {
			return true
		}
	}
	return false
}

func leads(link, host, project string) bool {
	link = strings.TrimRight(link, ".,;:!?)]}'\"*`")
	if !strings.Contains(link, "://") {
		_, at, _ := strings.Cut(link, "@")
		link = "ssh://" + strings.Replace(at, ":", "/", 1)
	}
	u, err := url.Parse(link)
	if err != nil || project == "" {
		return false
	}
	there := u.Host
	if u.Scheme == "ssh" {
		there = u.Hostname()
		host, _, _ = strings.Cut(host, ":")
	}
	at := strings.TrimSuffix(u.Path, "/")
	if !strings.EqualFold(there, host) || path.Clean(at) != at {
		return false
	}
	rest, ok := strings.CutPrefix(strings.ToLower(at), "/"+strings.ToLower(project))
	rest = strings.TrimPrefix(rest, ".git")
	return ok && (rest == "" || rest[0] == '/')
}

func Alone(project string) (name string, ok bool) {
	name = path.Base(project)
	return name, project != "" && strings.ContainsAny(name, "-_.")
}

func (w Words) Has(name string) bool {
	name = strings.ToLower(name)
	if name == "" {
		return false
	}
	for from := 0; ; from++ {
		at := strings.Index(w.text[from:], name)
		if at < 0 {
			return false
		}
		from += at
		if before, _ := utf8.DecodeLastRuneInString(w.text[:from]); !joins(before) && stops(w.text[from+len(name):]) {
			return true
		}
	}
}

func stops(rest string) bool {
	if after, ok := strings.CutPrefix(rest, ".git"); ok && ends(after) {
		return true
	}
	return ends(rest)
}

func ends(rest string) bool {
	next, _ := utf8.DecodeRuneInString(strings.TrimPrefix(rest, "."))
	return !joins(next)
}

func joins(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsMark(r) || strings.ContainsRune("-_./"+removed, r)
}
