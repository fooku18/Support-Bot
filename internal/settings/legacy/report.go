package legacy

import (
	"fmt"
	"strings"
	"unicode"

	"lumi/internal/redact"
)

const damaged = "cannot be read; the old store is damaged there."

type Report struct {
	From  string
	Comes []string
	Stays []string
	Then  []string
	Ended string
}

func (r Report) String() string {
	var out strings.Builder
	if r.From != "" {
		fmt.Fprintf(&out, "Settings of the TypeScript version (%s)\n", r.From)
	}
	for _, part := range []struct {
		title string
		lines []string
	}{{"Comes over", r.Comes}, {"Does not come over", r.Stays}, {"To do afterwards", r.Then}} {
		if len(part.lines) == 0 {
			continue
		}
		fmt.Fprintf(&out, "\n%s\n", part.title)
		for _, text := range part.lines {
			fmt.Fprintf(&out, "- %s\n", text)
		}
	}
	fmt.Fprintf(&out, "\n%s", r.Ended)
	return strings.TrimSpace(redact.Text(out.String()))
}

func line(format string, args ...any) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) {
			return r
		}
		return ' '
	}, fmt.Sprintf(format, args...))
}

func (m *mover) comes(format string, args ...any) {
	m.report.Comes = append(m.report.Comes, line(format, args...))
}

func (m *mover) stays(format string, args ...any) {
	m.report.Stays = append(m.report.Stays, line(format, args...))
}

func (m *mover) then(format string, args ...any) {
	m.report.Then = append(m.report.Then, line(format, args...))
}

func count(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}
