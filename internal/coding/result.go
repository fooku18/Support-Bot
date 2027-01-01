package coding

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"lumi/internal/run"
)

const (
	toldResultWords = 100
	mostResultWords = 120
)

const (
	noBoldLine   = "Its first line must be bold and say what changed: **What changed.**"
	noWorks      = "A line must begin with **Works:** and say what you checked and saw, in English also when the rest is in another language."
	noNotTested  = "A line must begin with **Not tested:** and name what nobody tested, or say nothing, in English also when the rest is in another language."
	resultTooBig = "It has %d words. Write at most %d; the rest belongs into the merge request."
)

var (
	works     = labelled("Works")
	notTested = labelled("Not tested")
)

func labelled(label string) *regexp.Regexp {
	const emphasis = `(\*{1,3}|_{1,3})?`
	return regexp.MustCompile(`(?m)^[ \t]*` + emphasis + label + emphasis + `:`)
}

func isBold(line string) bool {
	line = strings.TrimRight(strings.TrimSpace(line), ".:!")
	for _, mark := range []string{"**", "__"} {
		inner, opens := strings.CutPrefix(line, mark)
		inner, closes := strings.CutSuffix(inner, mark)
		if opens && closes && run.CountWords(inner) > 0 && !strings.Contains(inner, mark) {
			return true
		}
	}
	return false
}

func missesForm(answer string) (reasons []string) {
	line, _, _ := strings.Cut(strings.TrimSpace(answer), "\n")
	if !isBold(line) {
		reasons = append(reasons, noBoldLine)
	}
	if !works.MatchString(answer) {
		reasons = append(reasons, noWorks)
	}
	if !notTested.MatchString(answer) {
		reasons = append(reasons, noNotTested)
	}
	if n := run.CountWords(answer); n > mostResultWords {
		reasons = append(reasons, fmt.Sprintf(resultTooBig, n, toldResultWords))
	}
	return reasons
}

func (s *Service) Form(ctx context.Context, r run.Run, answer string) ([]string, error) {
	if r.Apart() {
		return nil, nil
	}
	var published bool
	err := s.DB.QueryRow(ctx, "select exists (select 1 from publications where run_id = $1 and iid <> 0 and commit <> '' and not sending)", r.ID).Scan(&published)
	if err != nil || !published {
		return nil, err
	}
	return missesForm(answer), nil
}
