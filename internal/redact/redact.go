package redact

import (
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	Mark    = "[redacted]"
	KeyMark = "[private key withheld]"

	before  = `(^|[^A-Za-z0-9]|\\[nrt]|%[0-9A-Fa-f]{2})`
	keyKind = `[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`
)

type token struct{ starts, rest string }

var tokens = []token{
	{"ghp_ gho_ ghu_ ghs_ ghr_", `[A-Za-z0-9]{20,}`},
	{"github_pat_", `[A-Za-z0-9_]{20,}`},
	{"xox", `[a-z]-[A-Za-z0-9-]{8,}`},
	{"xapp-", `[A-Za-z0-9-]{10,}`},
	{"sk-", `[A-Za-z0-9_-]{20,}`},
	{"ATATT ATCTT ATBB ATP", `[A-Za-z0-9_=-]{16,}`},
	{"ddpat_ ddsat_", `[A-Za-z0-9_-]{8,}`},
	{"AKIA ASIA", `[A-Z0-9]{16}\b`},
	{"AIza", `[A-Za-z0-9_-]{35}`},
	{"ya29. GOCSPX- hvs. hvb. hvr. npm_ glsa_ dckr_pat_ sntrys_ sntryu_", `[A-Za-z0-9_-]{20,}`},
	{"rk_live_ sk_live_", `[A-Za-z0-9]{16,}`},
	{"SG.", `[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`},
	{"LS0tLS1CRUdJTi", `[A-Za-z0-9+/=]{20,}`},
	{"eyJ", `[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`},
}

var gitlab = token{"glpat- gldt- glrt- glrtr- glcbt- glptt- glft- glsoat- glagent- gloas- glimt- glffct-", `[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*`}

func (t token) pattern() string {
	return "(?:" + strings.ReplaceAll(strings.ReplaceAll(t.starts, ".", `\.`), " ", "|") + ")" + t.rest
}

var shapes, starts = func() (*regexp.Regexp, []string) {
	all := strings.Fields(gitlab.starts)
	var forms []string
	for _, t := range tokens {
		all = append(all, strings.Fields(t.starts)...)
		forms = append(forms, t.pattern())
	}
	return regexp.MustCompile(before + "(" + strings.Join(forms, "|") + ")|(" + gitlab.pattern() + ")"), all
}()

var (
	privateKey     = regexp.MustCompile(`-----BEGIN ` + keyKind + `(?s:.*?)(?:-----END ` + keyKind + `|\z)`)
	keyTail        = regexp.MustCompile(`(?:[A-Za-z0-9+/=]{20,}(?:[\s>+-]|\\[nr])+)+(?:[A-Za-z0-9+/=]+(?:[\s>+-]|\\[nr])+)?-----END ` + keyKind)
	hookAddress    = regexp.MustCompile(`(hooks\.slack\.com/(?:services|workflows|triggers)/|/hooks/channel/[A-Za-z0-9_-]{12}\.)([A-Za-z0-9/_-]{20,})`)
	scheme         = regexp.MustCompile(`(?i)` + before + `((?:basic|bearer)[ \t]+)([A-Za-z0-9._~+/=-]{8,})`)
	urlCredentials = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]{0,24}://)(?:([^\s/@:"']*:([^\s/"']+))|([a-z0-9._~%-]{16,}))@`)
	Marker         = regexp.MustCompile(`\[secret-[0-9a-f]{10}\]`)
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
	if strings.Contains(text, "-----END ") {
		text = keyTail.ReplaceAllStringFunc(text, h.key)
	}
	if has(text, starts...) {
		text = replace(shapes, text, func(m []string) string {
			if plainName.MatchString(m[2] + m[3]) {
				return m[0]
			}
			return m[1] + h.secret(m[2]+m[3])
		})
	}
	text = replace(hookAddress, text, func(m []string) string { return m[1] + h.secret(m[2]) })
	lower := strings.ToLower(text)
	if has(lower, secretHints...) {
		text = h.assignments(text)
	}
	if has(lower, "basic", "bearer") {
		text = replace(scheme, text, func(m []string) string {
			if !looksRandom(m[3]) && !isPair(m[3]) {
				return m[0]
			}
			return m[1] + m[2] + h.secret(m[3])
		})
	}
	if !has(text, "://") || !has(text, "@") {
		return text
	}
	return replace(urlCredentials, text, func(m []string) string {
		if names(m[3]) && !looksRandom(m[4]) {
			return m[0]
		}
		return m[1] + h.secret(m[2]+m[4]) + "@"
	})
}

func has(text string, any ...string) bool {
	return slices.ContainsFunc(any, func(one string) bool { return strings.Contains(text, one) })
}

func replace(pattern *regexp.Regexp, text string, by func(m []string) string) string {
	return pattern.ReplaceAllStringFunc(text, func(found string) string {
		return by(pattern.FindStringSubmatch(found))
	})
}

func LooksRandom(value string) bool { return looksRandom(value) }

func looksRandom(value string) bool {
	value = Marker.ReplaceAllLiteralString(value, Mark)
	if len(value) < 8 || strings.ContainsAny(value, " \t\r\n") || plainName.MatchString(value) {
		return false
	}
	return digit.MatchString(value) && letter.MatchString(value) || len(value) >= 16 && mixedCase.MatchString(value)
}

func isPair(value string) bool {
	plain, err := base64.StdEncoding.DecodeString(value)
	return err == nil && utf8.Valid(plain) && strings.Contains(string(plain), ":")
}
