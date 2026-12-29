package depot

import (
	"context"
	"fmt"
	"strings"
)

const (
	mostDiffed = 500
	mostUnread = 20
	cutDiff    = "\n[The diff is cut here, after %d of its %d characters. Read the rest in the files.]"
	unread     = "\n[Not in this diff, because generated or too many: %s]"
)

func (w *Work) Diff(ctx context.Context, leaveOut func(path string) bool, most int) (text string, err error) {
	args := []string{"diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", w.Base, w.Commit, "--"}
	options := len(args)
	var left []string
	for _, c := range w.Changes {
		if leaveOut(c.Path) || len(args) == options+mostDiffed {
			left = append(left, c.Path)
		} else {
			args = append(args, ":(literal)"+c.Path)
		}
	}
	if len(args) > options {
		ctx, cancel := context.WithTimeout(ctx, longestCheck)
		defer cancel()
		raw, err := output(bounded(ctx, w.Dir, args...))
		if err != nil {
			return "", err
		}
		text = strings.ToValidUTF8(string(raw), "\uFFFD")
	}
	if all := []rune(text); len(all) > most {
		text = string(all[:most])
		text = text[:strings.LastIndexByte(text, '\n')+1] + fmt.Sprintf(cutDiff, most, len(all))
	}
	if more := len(left) - mostUnread; more > 0 {
		left = append(left[:mostUnread], fmt.Sprintf("and %d more", more))
	}
	if len(left) > 0 {
		text += fmt.Sprintf(unread, strings.Join(left, ", "))
	}
	return text, nil
}
