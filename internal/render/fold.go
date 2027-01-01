package render

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	codeBegins = "```\n"
	codeEnds   = "```\n"
)

var (
	heading = regexp.MustCompile(`^ {0,3}#{1,6}[ \t]+(?:#+|(.*?)(?:[ \t]+#+)?)[ \t]*$`)
	bullet  = regexp.MustCompile(`^([ \t]*)[-*+][ \t]+`)
)

func FirstLine(markdown string) string {
	for line := range strings.Lines(markdown) {
		if flat := Flat(line); strings.ContainsFunc(flat, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }) {
			return flat
		}
	}
	return Flat(markdown)
}

func Flat(markdown string) string {
	var words []string
	for line := range strings.Lines(Head(quiet(markdown), mostSection)) {
		if m := heading.FindStringSubmatch(strings.TrimRight(line, "\r\n")); m != nil {
			line = m[1]
		}
		words = append(words, strings.Fields(withoutBold(line))...)
	}
	return quiet(printable(strings.Join(words, " ")))
}

func printable(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, text)
}

func withoutBold(text string) string {
	for i := 0; i < len(text); {
		if text[i] == '`' {
			i += code(text[i:])
		} else if inner := strong(text, i); inner != "" {
			text = text[:i] + inner + text[i+len(inner)+4:]
		} else {
			i++
		}
	}
	return text
}

func Clip(text string, most int) string {
	if utf8.RuneCountInString(text) <= most {
		return text
	}
	return strings.TrimRight(string([]rune(text)[:most-1]), " ") + "…"
}

func Beside(text string, b Button) Block {
	section := Section(Mrkdwn(text))
	section["accessory"] = b.element()
	return section
}

type sections struct {
	all    []string
	now    strings.Builder
	size   int
	code   bool
	opened bool
}

func Sections(markdown string) []string {
	var s sections
	lines := strings.Split(quiet(printable(strings.ReplaceAll(markdown, "\r\n", "\n"))), "\n")
	for i := 0; i < len(lines); i++ {
		if _, rows := readTable(lines[i:]); rows > 0 {
			s.block(lines[i : i+rows])
			i += rows - 1
			continue
		}
		if m := opening.FindStringSubmatch(lines[i]); m != nil {
			end := closes(lines, i, m[1])
			if end < 0 {
				end = len(lines)
			}
			s.block(lines[i+1 : end])
			i = end
			continue
		}
		s.line(lines[i], mrkdwnOf)
	}
	s.flush()
	return s.all
}

func (s *sections) block(lines []string) {
	if strings.TrimSpace(strings.Join(lines, "")) == "" {
		return
	}
	s.code = true
	for _, line := range lines {
		s.line(line, codeOf)
	}
	s.end()
	s.code = false
}

func (s *sections) line(source string, show func(string) string) {
	around := 0
	if s.code {
		around = size(codeBegins + codeEnds)
	}
	shown := ""
	whole := size(source)+around <= mostSection
	if whole {
		shown = show(source) + "\n"
		whole = size(shown)+around <= mostSection
	}
	if !whole {
		first, rest := halves(source)
		s.line(first, show)
		s.line(rest, show)
		return
	}
	if s.size+size(shown)+around > mostSection {
		s.flush()
	}
	if s.code && !s.opened {
		s.opened = true
		s.add(codeBegins)
	}
	s.add(shown)
}

func (s *sections) add(text string) {
	s.now.WriteString(text)
	s.size += size(text)
}

func (s *sections) end() {
	if s.opened {
		s.opened = false
		s.add(codeEnds)
	}
}

func (s *sections) flush() {
	s.end()
	if text := strings.Trim(s.now.String(), "\n"); strings.TrimSpace(text) != "" {
		s.all = append(s.all, text)
	}
	s.now.Reset()
	s.size = 0
}

func halves(text string) (first, rest string) {
	first = Head(text, size(text)/2)
	if i := strings.LastIndexByte(first, ' '); i > 0 {
		return text[:i+1], text[i+1:]
	}
	return first, text[len(first):]
}

func codeOf(line string) string {
	return Escape(strings.ReplaceAll(line, "```", "`\u200b`\u200b`"))
}

func mrkdwnOf(line string) string {
	if m := heading.FindStringSubmatch(line); m != nil {
		return bolded(withoutBold(m[1]))
	}
	return marked(bullet.ReplaceAllString(line, "$1• "), false)
}

func bolded(line string) string { return marked(line, true) }

func marked(line string, bold bool) string {
	var b strings.Builder
	for _, one := range inline(line, bold) {
		e := one.(Block)
		text, _ := e["text"].(string)
		style, _ := e["style"].(Block)
		core := strings.TrimSpace(text)
		shown := Escape(core)
		if url, _ := e["url"].(string); url != "" {
			shown = Link(strings.ReplaceAll(url, "|", "%7C"), core)
		}
		if style["code"] != nil {
			shown = "`" + shown + "`"
		}
		if style["bold"] != nil && core != "" {
			shown = "*" + shown + "*"
		}
		if core == "" {
			b.WriteString(text)
			continue
		}
		before, after, _ := strings.Cut(text, core)
		b.WriteString(before + shown + after)
	}
	return b.String()
}
