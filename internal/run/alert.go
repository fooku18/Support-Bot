package run

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"lumi/internal/llm"
)

const (
	toldAlertWords = 200
	mostAlertWords = 250
)

const (
	sentBackNote = "This answer was not posted, because the answer to an alert has a fixed form:\n- %s\nWrite the whole answer again from what you have found. No more tool calls are possible. Only the new answer is posted, so leave this note out of it."
	headMissing  = "Its first line must begin with exactly one of **No action needed.**, **Keep an eye on it.** or **Action needed: <team or role>.**, in English also when the rest is in another language."
	tooManyWords = "It has %d words. Write at most %d."
)

const (
	alertHeads = `(No action needed|Keep an eye on it|Action needed: %[1]s*[\pL\pN]%[1]s*)`
	emphasis   = `(\*{1,3}|_{1,3})`
)

var (
	plainHead    = regexp.MustCompile(`^` + fmt.Sprintf(alertHeads, `[^.]`) + `\.`)
	boldHead     = regexp.MustCompile(`^` + emphasis + fmt.Sprintf(alertHeads, `[^*]`) + `(\.` + emphasis + `|` + emphasis + `\.)`)
	markdownLink = regexp.MustCompile(`\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)`)
)

func missing(answer string) (reasons []string) {
	line, _, _ := strings.Cut(strings.TrimSpace(answer), "\n")
	if !plainHead.MatchString(line) && !boldHead.MatchString(line) {
		reasons = append(reasons, headMissing)
	}
	if n := countWords(answer); n > mostAlertWords {
		reasons = append(reasons, fmt.Sprintf(tooManyWords, n, toldAlertWords))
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
	reasons := missing(answer)
	if len(reasons) == 0 {
		return false, nil
	}
	limits := j.stage.Limits
	if j.secondTry() || !last.answers() || len(calls(last)) > 0 || j.Steps >= limits.Steps || limits.Work-j.worked < LastStepNeeds {
		e.Log.Warn("the answer to an alert misses its form and is posted", "run", j.ID, "words", countWords(answer), "head", !slices.Contains(reasons, headMissing), "second_try", j.secondTry())
		return false, nil
	}
	note := turn{Message: llm.Message{Role: llm.User, Run: j.ID, Blocks: []llm.Block{{Kind: llm.Text, Text: fmt.Sprintf(sentBackNote, strings.Join(reasons, "\n- "))}}}}
	if err := e.store.step(ctx, j.Run, len(j.turns), note); err != nil {
		return false, err
	}
	j.turns = append(j.turns, note)
	e.Log.Info("the answer to an alert goes back to the model", "run", j.ID, "words", countWords(answer), "head", !slices.Contains(reasons, headMissing))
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
