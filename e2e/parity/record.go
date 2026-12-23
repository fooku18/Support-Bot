package parity

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

const (
	both     = ' '
	baseline = '-'
	now      = '+'
	reason   = '@'
)

var reasoned = regexp.MustCompile(`^@ ([A-Z]+-\d+|[a-z-]+): .`)

type hunk struct{ was, is []string }

func (h hunk) key() string { return strings.Join(h.was, "\n") + "\n\x00\n" + strings.Join(h.is, "\n") }

func split(text string) []string { return strings.Split(strings.TrimSuffix(text, "\n"), "\n") }

func compare(was, is []string) (common []string, hunks []hunk) {
	longest := make([][]int32, len(was)+1)
	for i := range longest {
		longest[i] = make([]int32, len(is)+1)
	}
	for i := len(was) - 1; i >= 0; i-- {
		for j := len(is) - 1; j >= 0; j-- {
			if longest[i][j] = max(longest[i+1][j], longest[i][j+1]); was[i] == is[j] {
				longest[i][j] = longest[i+1][j+1] + 1
			}
		}
	}
	var open hunk
	i, j := 0, 0
	for i < len(was) || j < len(is) {
		switch {
		case i < len(was) && j < len(is) && was[i] == is[j]:
			common, hunks, open = append(common, was[i]), append(hunks, open), hunk{}
			i, j = i+1, j+1
		case j == len(is) || i < len(was) && longest[i+1][j] >= longest[i][j+1]:
			open.was = append(open.was, was[i])
			i++
		default:
			open.is = append(open.is, is[j])
			j++
		}
	}
	return common, append(hunks, open)
}

func reasons(record string) map[string][]string {
	out := map[string][]string{}
	var open hunk
	var why []string
	for _, line := range append(split(record), " ") {
		switch line[0] {
		case reason:
			if len(open.was)+len(open.is) > 0 {
				out[open.key()] = why
				open, why = hunk{}, nil
			}
			why = append(why, line)
		case baseline:
			open.was = append(open.was, line[1:])
		case now:
			open.is = append(open.is, line[1:])
		default:
			if len(open.was)+len(open.is) > 0 {
				out[open.key()] = why
			}
			open, why = hunk{}, nil
		}
	}
	return out
}

func Merge(was, is, earlier string) (record string, open int) {
	why := map[string][]string{}
	if earlier != "" {
		why = reasons(earlier)
	}
	common, hunks := compare(split(was), split(is))
	var out strings.Builder
	for i, h := range hunks {
		if len(h.was)+len(h.is) > 0 {
			known := why[h.key()]
			if len(known) == 0 {
				known = []string{"@ "}
				open++
			}
			for _, line := range known {
				out.WriteString(line + "\n")
			}
			for _, line := range h.was {
				out.WriteString("-" + line + "\n")
			}
			for _, line := range h.is {
				out.WriteString("+" + line + "\n")
			}
		}
		if i < len(common) {
			out.WriteString(" " + common[i] + "\n")
		}
	}
	return out.String(), open
}

func side(record string, which byte) string {
	var out strings.Builder
	for _, line := range split(record) {
		if line != "" && (line[0] == both || line[0] == which) {
			out.WriteString(line[1:] + "\n")
		}
	}
	return out.String()
}

func Now(record string) string { return side(record, now) }

func Baseline(record string) string { return side(record, baseline) }

func Differs(want, got string) string {
	common, hunks := compare(split(want), split(got))
	var out strings.Builder
	at := 1
	for i, h := range hunks {
		if len(h.was)+len(h.is) > 0 {
			fmt.Fprintf(&out, "line %d, after %q:\n", at, append([]string{""}, common...)[i])
			for _, line := range h.was {
				out.WriteString("-" + line + "\n")
			}
			for _, line := range h.is {
				out.WriteString("+" + line + "\n")
			}
		}
		at += len(h.is) + 1
	}
	return out.String()
}

func Unexplained(record string, known func(id string) bool) (out []string) {
	lines := split(record)
	for i, line := range lines {
		switch line[0] {
		case baseline, now:
			if i == 0 || lines[i-1][0] == both {
				out = append(out, line)
			}
		case reason:
			if m := reasoned.FindStringSubmatch(line); m == nil || !known(m[1]) {
				out = append(out, line)
			}
		}
	}
	return slices.Compact(out)
}
