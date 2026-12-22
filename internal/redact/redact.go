package redact

import (
	"regexp"
	"strings"
)

const (
	Mark    = "[redacted]"
	keyMark = "[private key withheld]"
)

var (
	privateKey = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?s:.*?)(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|\z)`)
	shapes     = regexp.MustCompile(strings.Join([]string{
		`gl(?:pat|dt|rt|rtr|cbt|ptt|ft|soat|agent|oas|imt|ffct)-[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*`,
		`\bgh[pousr]_[A-Za-z0-9]{20,}`,
		`\bgithub_pat_[A-Za-z0-9_]{20,}`,
		`\bxox[a-z]-[A-Za-z0-9-]{8,}`,
		`\bxapp-[A-Za-z0-9-]{10,}`,
		`\bsk-[A-Za-z0-9_-]{20,}`,
		`\bAT(?:ATT|CTT|BB|P)[A-Za-z0-9_=-]{16,}`,
		`\bdd(?:pat|sat)_[A-Za-z0-9_-]{8,}`,
		`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`,
		`\bAIza[A-Za-z0-9_-]{35}`,
		`\bhv[sbr]\.[A-Za-z0-9_-]{20,}`,
		`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
	}, "|"))
	scheme         = regexp.MustCompile(`(?i)\b((?:basic|bearer)[ \t]+)([A-Za-z0-9._~+/=-]{8,})`)
	urlCredentials = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]{0,24}://)([^\s/@:"']*:([^\s/"']+))@`)
	digit          = regexp.MustCompile(`[0-9]`)
	letter         = regexp.MustCompile(`[A-Za-z]`)
	mixedCase      = regexp.MustCompile(`.[a-z].*[A-Z]|.[A-Z].*[a-z]`)
)

func Secrets(text string) string {
	text = withoutHeld(text)
	text = privateKey.ReplaceAllLiteralString(text, keyMark)
	text = shapes.ReplaceAllStringFunc(text, func(found string) string {
		if strings.HasPrefix(found, "sk-") && !digit.MatchString(found) {
			return found
		}
		return Mark
	})
	text = assignments(text)
	text = replace(scheme, text, func(m []string) string {
		if !looksRandom(m[2]) {
			return m[0]
		}
		return m[1] + Mark
	})
	return replace(urlCredentials, text, func(m []string) string {
		if names(m[3]) {
			return m[0]
		}
		return m[1] + Mark + "@"
	})
}

func replace(pattern *regexp.Regexp, text string, by func(m []string) string) string {
	return pattern.ReplaceAllStringFunc(text, func(found string) string {
		return by(pattern.FindStringSubmatch(found))
	})
}

func looksRandom(value string) bool {
	if len(value) < 8 {
		return false
	}
	return digit.MatchString(value) && letter.MatchString(value) || len(value) >= 16 && mixedCase.MatchString(value)
}
