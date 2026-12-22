package redact

import (
	"encoding/base64"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	Mark    = "[redacted]"
	KeyMark = "[private key withheld]"

	before  = `(^|[^A-Za-z0-9]|\\[nrt]|%[0-9A-Fa-f]{2})`
	keyKind = `[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`
)

var (
	privateKey = regexp.MustCompile(`-----BEGIN ` + keyKind + `(?s:.*?)(?:-----END ` + keyKind + `|\z)`)
	keyTail    = regexp.MustCompile(`(?:[A-Za-z0-9+/=]{20,}(?:[\s>+-]|\\[nr])+)+(?:[A-Za-z0-9+/=]+(?:[\s>+-]|\\[nr])+)?-----END ` + keyKind)
	shapes     = regexp.MustCompile(before + `(` + strings.Join([]string{
		`gh[pousr]_[A-Za-z0-9]{20,}`,
		`github_pat_[A-Za-z0-9_]{20,}`,
		`xox[a-z]-[A-Za-z0-9-]{8,}`,
		`xapp-[A-Za-z0-9-]{10,}`,
		`sk-[A-Za-z0-9_-]{20,}`,
		`AT(?:ATT|CTT|BB|P)[A-Za-z0-9_=-]{16,}`,
		`dd(?:pat|sat)_[A-Za-z0-9_-]{8,}`,
		`(?:AKIA|ASIA)[A-Z0-9]{16}\b`,
		`AIza[A-Za-z0-9_-]{35}`,
		`ya29\.[A-Za-z0-9_-]{20,}`,
		`GOCSPX-[A-Za-z0-9_-]{20,}`,
		`hv[sbr]\.[A-Za-z0-9_-]{20,}`,
		`[rs]k_live_[A-Za-z0-9]{16,}`,
		`(?:npm|glsa|dckr_pat|sntry[su])_[A-Za-z0-9_-]{20,}`,
		`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
		`LS0tLS1CRUdJTi[A-Za-z0-9+/=]{20,}`,
		`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
	}, "|") + `)|(gl(?:pat|dt|rt|rtr|cbt|ptt|ft|soat|agent|oas|imt|ffct)-[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*)`)
	slackHook      = regexp.MustCompile(`(hooks\.slack\.com/(?:services|workflows|triggers)/)([A-Za-z0-9/_-]{20,})`)
	scheme         = regexp.MustCompile(`(?i)` + before + `((?:basic|bearer)[ \t]+)([A-Za-z0-9._~+/=-]{8,})`)
	urlCredentials = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]{0,24}://)(?:([^\s/@:"']*:([^\s/"']+))|([a-z0-9._~%-]{16,}))@`)
	marker         = regexp.MustCompile(`\[secret-[0-9a-f]{10}\]`)
	digit          = regexp.MustCompile(`[0-9]`)
	letter         = regexp.MustCompile(`[A-Za-z]`)
	mixedCase      = regexp.MustCompile(`.[a-z].*[A-Z]|.[A-Z].*[a-z]`)
	plainName      = regexp.MustCompile(`^(?:[a-z]+|[0-9]+)(?:[-_.](?:[a-z]+|[0-9]+)){2,}$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$`)
)

type hiding struct {
	held   func(text string) string
	secret func(secret string) string
	key    func(key string) string
}

var plain = hiding{withoutHeld, func(string) string { return Mark }, func(string) string { return KeyMark }}

func Secrets(text string) string { return plain.secrets(text) }

func Mask(text string, mark func(secret string) string) string {
	return hiding{func(text string) string { return replaceHeld(text, mark) }, mark, mark}.secrets(text)
}

func (h hiding) secrets(text string) string {
	text = h.held(text)
	text = privateKey.ReplaceAllStringFunc(text, h.key)
	text = keyTail.ReplaceAllStringFunc(text, h.key)
	text = replace(shapes, text, func(m []string) string {
		if plainName.MatchString(m[2] + m[3]) {
			return m[0]
		}
		return m[1] + h.secret(m[2]+m[3])
	})
	text = replace(slackHook, text, func(m []string) string { return m[1] + h.secret(m[2]) })
	text = h.assignments(text)
	text = replace(scheme, text, func(m []string) string {
		if !looksRandom(m[3]) && !isPair(m[3]) {
			return m[0]
		}
		return m[1] + m[2] + h.secret(m[3])
	})
	return replace(urlCredentials, text, func(m []string) string {
		if names(m[3]) && !looksRandom(m[4]) {
			return m[0]
		}
		return m[1] + h.secret(m[2]+m[4]) + "@"
	})
}

func replace(pattern *regexp.Regexp, text string, by func(m []string) string) string {
	return pattern.ReplaceAllStringFunc(text, func(found string) string {
		return by(pattern.FindStringSubmatch(found))
	})
}

func LooksRandom(value string) bool { return looksRandom(value) }

func looksRandom(value string) bool {
	value = marker.ReplaceAllLiteralString(value, Mark)
	if len(value) < 8 || strings.ContainsAny(value, " \t\r\n") || plainName.MatchString(value) {
		return false
	}
	return digit.MatchString(value) && letter.MatchString(value) || len(value) >= 16 && mixedCase.MatchString(value)
}

func isPair(value string) bool {
	plain, err := base64.StdEncoding.DecodeString(value)
	return err == nil && utf8.Valid(plain) && strings.Contains(string(plain), ":")
}
