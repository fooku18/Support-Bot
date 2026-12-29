package review

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"lumi/internal/gitlabapi"
	"lumi/internal/integrations/gitlabtool"
)

const reach = 20

type line struct {
	Path string `json:"path"`
	Side string `json:"side"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

func (l line) in(d gitlabapi.Diff) bool {
	if l.Side == "old" {
		return d.OldPath == l.Path
	}
	return d.NewPath == l.Path
}

var hunk = regexp.MustCompile(`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`)

func number(text string, fallback int) int {
	if n, err := strconv.Atoi(text); err == nil {
		return n
	}
	return fallback
}

func (l line) find(d gitlabapi.Diff) (*gitlabapi.Position, error) {
	if gitlabtool.Sensitive(d.OldPath) || gitlabtool.Sensitive(d.NewPath) {
		return nil, errors.New("the diff of a sensitive file is not used")
	}
	if d.Collapsed || d.TooLarge || d.Diff == nil || *d.Diff == "" {
		return nil, errors.New("GitLab does not show the diff of this file")
	}
	wanted := strings.TrimRightFunc(l.Text, unicode.IsSpace)
	far := 0
	if strings.ContainsFunc(wanted, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) }) {
		far = reach
	}
	var nearest *gitlabapi.Position
	best, twice := far+1, false
	from, to, oldLeft, newLeft := 0, 0, 0, 0
	for row := range strings.SplitSeq(*d.Diff, "\n") {
		if oldLeft == 0 && newLeft == 0 {
			if m := hunk.FindStringSubmatch(row); m != nil {
				from, oldLeft, to, newLeft = number(m[1], 0), number(m[2], 1), number(m[3], 0), number(m[4], 1)
			}
			continue
		}
		if row == "" {
			break
		}
		mark, text := row[0], row[1:]
		if mark == '\\' {
			continue
		}
		inOld, inNew := mark != '+', mark != '-'
		if mark != '+' && mark != '-' && mark != ' ' || inOld && oldLeft == 0 || inNew && newLeft == 0 {
			break
		}
		at, here := to, inNew
		if l.Side == "old" {
			at, here = from, inOld
		}
		if away := max(at-l.Line, l.Line-at); here && away <= best && away <= far && strings.TrimRightFunc(text, unicode.IsSpace) == wanted {
			twice = away == best
			best, nearest = away, &gitlabapi.Position{Type: "text", OldPath: d.OldPath, NewPath: d.NewPath}
			if inOld {
				nearest.OldLine = from
			}
			if inNew {
				nearest.NewLine = to
			}
		}
		if inOld {
			from, oldLeft = from+1, oldLeft-1
		}
		if inNew {
			to, newLeft = to+1, newLeft-1
		}
	}
	switch {
	case oldLeft > 0 || newLeft > 0:
		return nil, errors.New("the diff of this file is cut off")
	case nearest == nil && far > 0:
		return nil, fmt.Errorf("no line with this text within %d lines in the diff", reach)
	case nearest == nil:
		return nil, errors.New("the named line does not have this text in the diff, and a text without a letter or a digit is not looked for elsewhere")
	case twice:
		return nil, errors.New("two lines with this text are equally near")
	}
	return nearest, nil
}
