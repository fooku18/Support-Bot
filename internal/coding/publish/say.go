package publish

import (
	"regexp"
	"strings"

	"lumi/internal/redact"
)

const (
	MostReply = 8000
	cutHere   = "\n\n[The text was cut here.]"
	joiner    = "\u2060"
)

var (
	atSign  = regexp.MustCompile(`(?i)(@|&(?:#0*64|#x0*40|commat);)` + joiner + `*`)
	slashed = regexp.MustCompile(`(?m)^([ \t]*)/`)
	control = regexp.MustCompile("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]")
)

func Quiet(text string, most int) string {
	text = redact.Marker.ReplaceAllLiteralString(redact.Text(newlines.Replace(text)), redact.Mark)
	text = atSign.ReplaceAllString(control.ReplaceAllString(text, " "), "$1"+joiner)
	text = strings.TrimSpace(slashed.ReplaceAllString(text, `$1\/`))
	if runes := []rune(text); len(runes) > most {
		text = string(runes[:most-len(cutHere)]) + cutHere
	}
	return text
}
