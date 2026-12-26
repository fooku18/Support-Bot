package redact

import (
	"bytes"
	"cmp"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

const shortestHeld = 8

var held struct {
	sync.Mutex
	secrets  map[string]bool
	replacer atomic.Pointer[strings.Replacer]
	forms    atomic.Pointer[[]string]
}

func Hold(secret string) {
	if len(secret) < shortestHeld {
		return
	}
	held.Lock()
	defer held.Unlock()
	if held.secrets[secret] {
		return
	}
	if held.secrets == nil {
		held.secrets = map[string]bool{}
	}
	held.secrets[secret] = true
	prepare()
}

func Release(secret string) {
	held.Lock()
	defer held.Unlock()
	if held.secrets[secret] {
		delete(held.secrets, secret)
		prepare()
	}
}

func prepare() {
	var forms []string
	for s := range held.secrets {
		forms = append(forms, writtenAs(s)...)
	}
	slices.SortFunc(forms, func(a, b string) int { return cmp.Or(len(b)-len(a), strings.Compare(a, b)) })
	var pairs []string
	forms = slices.Compact(forms)
	held.forms.Store(&forms)
	for _, form := range forms {
		pairs = append(pairs, form, Mark)
	}
	held.replacer.Store(strings.NewReplacer(pairs...))
}

func Held(text string) bool { return withoutHeld(text) != text }

func withoutHeld(text string) string {
	if r := held.replacer.Load(); r != nil {
		return r.Replace(text)
	}
	return text
}

func replaceHeld(text string, mark func(secret string) string) string {
	forms := held.forms.Load()
	if forms == nil {
		return text
	}
	for _, form := range *forms {
		if strings.Contains(text, form) {
			text = strings.ReplaceAll(text, form, mark(form))
		}
	}
	return text
}

func writtenAs(secret string) []string {
	quoted, _ := json.Marshal(secret)
	inJSON := string(quoted[1 : len(quoted)-1])
	plainer := strings.NewReplacer(`\u0026`, "&", `\u003c`, "<", `\u003e`, ">").Replace(inJSON)
	forms := []string{secret, url.QueryEscape(secret), url.PathEscape(secret), inJSON, plainer, strings.ReplaceAll(plainer, "/", `\/`)}
	for shift := range 3 {
		shifted := append(bytes.Repeat([]byte{0}, shift), secret...)
		from, to := (shift*8+5)/6, len(shifted)*8/6
		forms = append(forms,
			base64.RawStdEncoding.EncodeToString(shifted)[from:to],
			base64.RawURLEncoding.EncodeToString(shifted)[from:to])
	}
	return forms
}
