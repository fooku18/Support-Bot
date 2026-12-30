package run

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"lumi/internal/db"
	"lumi/internal/llm"
)

const (
	toldAlertWords = 200
	mostAlertWords = 250
	oftenFrom      = 3
	linesToAnEnd   = 2
)

const (
	sentBackNote = "This answer was not posted, because the answer to an alert has a fixed form:\n- %s\nWrite the whole answer again from what you have found. No more tool calls are possible. Only the new answer is posted, so leave this note out of it."
	headMissing  = "Its first line must begin with exactly one of **No action needed.**, **Keep an eye on it.** or **Action needed: <team or role>.**, in English also when the rest is in another language."
	tooManyWords = "It has %d words. Write at most %d."
	noProposal   = "It must end with exactly one of **Proposal: adjust the alert.**, **Proposal: fix the cause.** or **Proposal: accept it.** at the beginning of a line of its own, in English also when the rest is in another language, and one sentence why."
	cameOften    = "Came %d times in 30 days."
)

const (
	alertHeads = `(No action needed|Keep an eye on it|Action needed: %[1]s*[\pL\pN]%[1]s*)`
	proposals  = `Proposal: (adjust the alert|fix the cause|accept it)`
	emphasis   = `(\*{1,3}|_{1,3})`
)

var (
	plainHead    = plain(fmt.Sprintf(alertHeads, `[^.]`))
	boldHead     = bold(fmt.Sprintf(alertHeads, `[^*]`))
	plainOffer   = plain(proposals)
	boldOffer    = bold(proposals)
	markdownLink = regexp.MustCompile(`\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)`)
)

func plain(words string) *regexp.Regexp { return regexp.MustCompile(`^` + words + `\.`) }

func bold(words string) *regexp.Regexp {
	return regexp.MustCompile(`^` + emphasis + words + `(\.` + emphasis + `|` + emphasis + `\.)`)
}

type Recurrence struct {
	Times int       `db:"times"`
	Since time.Time `db:"since"`
}

func (r Run) Recurs(ctx context.Context, q db.Querier) (often Recurrence, yes bool, err error) {
	if r.Kind != Alert {
		return Recurrence{}, false, nil
	}
	often, err = db.One[Recurrence](ctx, q, "select times, since from alerts where team_id = $1 and channel_id = $2 and source_ts = $3 and times >= $4 and since is not null", r.TeamID, r.ChannelID, r.SourceTS, oftenFrom)
	if errors.Is(err, db.ErrNotFound) {
		return Recurrence{}, false, nil
	}
	return often, err == nil, err
}

func (e *Engine) withCount(ctx context.Context, r Run, answer string) (string, error) {
	often, recurs, err := r.Recurs(ctx, e.DB)
	if err != nil || !recurs {
		return answer, err
	}
	return strings.TrimRightFunc(answer, unicode.IsSpace) + "\n\n" + fmt.Sprintf(cameOften, often.Times), nil
}

func proposes(answer string) bool {
	found, after := 0, 0
	for line := range strings.Lines(answer) {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		after++
		if plainOffer.MatchString(line) || boldOffer.MatchString(line) {
			found, after = found+1, 1
		}
	}
	return found == 1 && after <= linesToAnEnd
}

func missing(answer string, recurs bool) (reasons []string) {
	line, _, _ := strings.Cut(strings.TrimSpace(answer), "\n")
	if !plainHead.MatchString(line) && !boldHead.MatchString(line) {
		reasons = append(reasons, headMissing)
	}
	if n := countWords(answer); n > mostAlertWords {
		reasons = append(reasons, fmt.Sprintf(tooManyWords, n, toldAlertWords))
	}
	if recurs && !proposes(answer) {
		reasons = append(reasons, noProposal)
	}
	return reasons
}

func countWords(text string) (n int) {
	for word := range strings.FieldsSeq(markdownLink.ReplaceAllString(text, "$1")) {
		if strings.ContainsFunc(word, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) }) {
			n++
		}
	}
	return n
}

func (t turn) answers() bool {
	return t.Role == llm.Assistant && t.stop == llm.StopEnd && strings.TrimSpace(llm.JoinText(t.Blocks)) != ""
}

func sentBack(turns []turn, i int) bool {
	return i > 0 && turns[i].Role == llm.User && turns[i-1].Run == turns[i].Run && turns[i-1].answers()
}

func (j *job) secondTry() bool {
	for i, t := range j.turns {
		if t.Run == j.ID && sentBack(j.turns, i) {
			return true
		}
	}
	return false
}

func asPosted(turns []turn, working string) []turn {
	out := slices.Clone(turns)
	for i := len(out) - 1; i > 0; i-- {
		if out[i].Run == working || !sentBack(out, i) {
			continue
		}
		end := i + 1
		for end < len(out) && out[end].Run == out[i].Run {
			end++
		}
		if out[end-1].answers() {
			out = slices.Delete(out, i-1, i+1)
		} else {
			out = slices.Delete(out, i, end)
		}
	}
	return out
}

func (e *Engine) sendBack(ctx context.Context, j *job, last turn, answer string) (sent bool, err error) {
	if j.Kind != Alert {
		return false, nil
	}
	_, recurs, err := j.Recurs(ctx, e.DB)
	if err != nil {
		return false, err
	}
	reasons := missing(answer, recurs)
	if len(reasons) == 0 {
		return false, nil
	}
	limits := j.stage.Limits
	if j.secondTry() || !last.answers() || len(calls(last)) > 0 || j.Steps >= limits.Steps || limits.Work-j.worked < LastStepNeeds {
		e.Log.Warn("the answer to an alert misses its form and is posted", "run", j.ID, "words", countWords(answer), "head", !slices.Contains(reasons, headMissing), "proposal_missing", slices.Contains(reasons, noProposal), "second_try", j.secondTry())
		return false, nil
	}
	note := turn{Message: llm.Message{Role: llm.User, Run: j.ID, Blocks: []llm.Block{{Kind: llm.Text, Text: fmt.Sprintf(sentBackNote, strings.Join(reasons, "\n- "))}}}}
	if err := e.store.step(ctx, j.Run, len(j.turns), note); err != nil {
		return false, err
	}
	j.turns = append(j.turns, note)
	e.Log.Info("the answer to an alert goes back to the model", "run", j.ID, "words", countWords(answer), "head", !slices.Contains(reasons, headMissing), "proposal_missing", slices.Contains(reasons, noProposal))
	return true, nil
}

func (e *Engine) answerInHand(ctx context.Context, j *job) (answer string, found bool, err error) {
	if j.Kind != Alert {
		return "", false, nil
	}
	if j.turns == nil {
		if j.turns, err = e.store.history(ctx, j.ConversationID); err != nil {
			return "", false, err
		}
	}
	if !j.secondTry() {
		return "", false, nil
	}
	turns := asPosted(j.turns, "")
	return answerText(turns[len(turns)-1]), true, nil
}

func answerText(t turn) string {
	return strings.ReplaceAll(llm.JoinText(t.Blocks), "\x00", "\uFFFD")
}
