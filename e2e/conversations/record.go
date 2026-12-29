package conversations

import (
	"fmt"
	"strings"
)

type change struct{ was, is []string }

func split(text string) []string { return strings.Split(strings.TrimSuffix(text, "\n"), "\n") }

func compare(was, is []string) (common []string, changes []change) {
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
	var open change
	i, j := 0, 0
	for i < len(was) || j < len(is) {
		switch {
		case i < len(was) && j < len(is) && was[i] == is[j]:
			common, changes, open = append(common, was[i]), append(changes, open), change{}
			i, j = i+1, j+1
		case j == len(is) || i < len(was) && longest[i+1][j] >= longest[i][j+1]:
			open.was = append(open.was, was[i])
			i++
		default:
			open.is = append(open.is, is[j])
			j++
		}
	}
	return common, append(changes, open)
}

func Differs(recorded, now string) string {
	common, changes := compare(split(recorded), split(now))
	var out strings.Builder
	at := 1
	for i, c := range changes {
		if len(c.was)+len(c.is) > 0 {
			fmt.Fprintf(&out, "line %d, after %q:\n", at, append([]string{""}, common...)[i])
			for _, line := range c.was {
				out.WriteString("-" + line + "\n")
			}
			for _, line := range c.is {
				out.WriteString("+" + line + "\n")
			}
		}
		at += len(c.was) + 1
	}
	return out.String()
}
