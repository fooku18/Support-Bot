package publish

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"lumi/internal/redact"
)

const (
	MostWhat     = 8000
	mostTitle    = 120
	mostChecks   = 8000
	mostBeyond   = 4000
	mostCell     = 120
	sectionStart = "<!-- support-agent:start -->"
	sectionEnd   = "<!-- support-agent:end -->"
	noTitle      = "task update"
	noReason     = "no reason given"
)

type Report struct {
	What   string
	Media  []Media
	Checks []Check
	Beyond []Deviation
}

type Media struct {
	Name, Caption string
	Data          []byte
	markdown      string
}

type Result int

const (
	NotRun Result = iota
	Failed
	Passed
)

type Check struct {
	Command string
	Dir     string
	Last    Result
	Before  Result
	Edited  bool
	Only    bool
	At      time.Time
	Reason  string
}

type Deviation struct {
	File, Note, Reason string
}

func (r Result) String() string { return [...]string{"not run", "failed", "passed"}[r] }

func (c Check) Name() string {
	if c.Dir == "" {
		return code(c.Command)
	}
	return code(c.Command) + " in " + code(c.Dir)
}

func (c Check) State() string {
	switch {
	case c.Last == NotRun:
		return "not run"
	case c.Only:
		return c.Last.String() + ", run only before the change"
	case c.Edited:
		return c.Last.String() + ", files changed since"
	}
	return c.Last.String()
}

func (c Check) Holds() bool {
	return c.Last == Failed && c.Reason == "" && (c.Only || c.Before != Failed)
}

func plain(text string) string { return strings.Join(strings.Fields(redact.Text(text)), " ") }

func short(text string, most int) string {
	if utf8.RuneCountInString(text) <= most {
		return text
	}
	return string([]rune(text)[:most-1]) + "…"
}

func code(text string) string {
	return "`" + strings.ReplaceAll(strings.ReplaceAll(short(plain(text), mostCell), "`", "'"), "|", `\|`) + "`"
}

var (
	draftMark   = regexp.MustCompile(`(?i)^\s*(?:\[draft\]|\(draft\)|draft:)\s*`)
	quickAction = regexp.MustCompile(`(?m)^([ \t]*)/([A-Za-z_]+)([ \t\r]|$)`)
)

func withoutDraft(title string) string {
	for draftMark.MatchString(title) {
		title = draftMark.ReplaceAllString(title, "")
	}
	return strings.TrimSpace(title)
}

func title(text string) string {
	first, _, _ := strings.Cut(strings.TrimSpace(redact.Text(text)), "\n")
	return cmp.Or(strings.TrimSpace(short(withoutDraft(first), mostTitle)), noTitle)
}

func harmless(text string) string {
	text = strings.ReplaceAll(redact.Text(text), "<!-- support-agent", "<!-- support-agent ")
	return quickAction.ReplaceAllString(strings.ReplaceAll(text, "\r\n", "\n"), `$1\/$2$3`)
}

func bounded(rows []string, most int, more string) []string {
	size := 0
	for i, row := range rows {
		if size += utf8.RuneCountInString(row) + 1; size > most {
			return append(slices.Clone(rows[:i]), "", fmt.Sprintf(more, len(rows)-i))
		}
	}
	return rows
}

func (r Report) verified() string {
	if len(r.Checks) == 0 {
		return "## How I verified\n\nNo check was run."
	}
	checks := slices.Clone(r.Checks)
	slices.SortStableFunc(checks, func(a, b Check) int { return cmp.Compare(b.rank(), a.rank()) })
	var rows, reasons []string
	for _, c := range checks {
		before := ""
		if c.Before != NotRun {
			before = c.Before.String()
		}
		rows = append(rows, fmt.Sprintf("| %s | %s | %s |", c.Name(), c.State(), before))
		if c.Reason != "" && c.Last == Failed {
			reasons = append(reasons, "- "+c.Name()+": "+plain(c.Reason))
		}
	}
	lines := append([]string{"## How I verified", "", "| Check | Result | Before the change |", "| --- | --- | --- |"}, bounded(rows, mostChecks*3/4, "… and %d more checks")...)
	if len(reasons) > 0 {
		lines = append(append(lines, "", "Why a check fails:", ""), bounded(reasons, mostChecks/4, "… and %d more reasons")...)
	}
	return strings.Join(lines, "\n")
}

func (c Check) rank() int {
	switch {
	case c.Last == Failed:
		return 2
	case c.Last == NotRun:
		return 1
	}
	return 0
}

func (r Report) beyond() string {
	if len(r.Beyond) == 0 {
		return ""
	}
	var rows []string
	for _, d := range r.Beyond {
		rows = append(rows, fmt.Sprintf("- %s (%s): %s", code(d.File), d.Note, cmp.Or(plain(d.Reason), noReason)))
	}
	return "## Changes beyond the plan\n\n" + strings.Join(bounded(rows, mostBeyond, "… and %d more files"), "\n")
}

type mark struct {
	task         string
	run          int
	commit, tree string
}

func (m mark) message(title string) string {
	return fmt.Sprintf("%s\n\n[task:%s] run-%d tree:%s\n", title, m.task, m.run, m.tree)
}

func (r Report) section(m mark) string {
	parts := []string{sectionStart, short(strings.TrimSpace(r.What), MostWhat)}
	for _, one := range r.Media {
		if one.markdown != "" {
			parts = append(parts, "**"+plain(cmp.Or(one.Caption, one.Name))+"**", one.markdown)
		}
	}
	parts = append(parts, r.verified(), r.beyond())
	for i := 1; i < len(parts); i++ {
		parts[i] = harmless(parts[i])
	}
	parts = append(parts, fmt.Sprintf("Task: %s | Run: %d | Commit: %s | Tree: %s", m.task, m.run, m.commit, m.tree), "[task:"+m.task+"]\n"+sectionEnd)
	return strings.Join(slices.DeleteFunc(parts, func(p string) bool { return p == "" }), "\n\n")
}

func replaced(description, section string) (string, bool) {
	starts, ends := strings.Count(description, sectionStart), strings.Count(description, sectionEnd)
	from, to := strings.Index(description, sectionStart), strings.Index(description, sectionEnd)
	switch {
	case starts == 0 && ends == 0 && strings.TrimSpace(description) == "":
		return section, true
	case starts == 0 && ends == 0:
		return description + "\n\n" + section, true
	case starts != 1 || ends != 1 || to < from:
		return "", false
	}
	return description[:from] + section + description[to+len(sectionEnd):], true
}
