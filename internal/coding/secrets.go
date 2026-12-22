package coding

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"

	"lumi/internal/redact"
)

var marker = regexp.MustCompile(`\[secret-[0-9a-f]{10}\]`)

type secrets struct {
	mu    sync.Mutex
	known map[string]string
}

type masked struct {
	text  string
	shown map[string]string
}

func (one *session) mask(text string) masked {
	m := masked{shown: map[string]string{}}
	one.secrets.mu.Lock()
	known := maps.Clone(one.secrets.known)
	one.secrets.mu.Unlock()
	for _, mark := range slices.SortedFunc(maps.Keys(known), func(a, b string) int { return len(known[b]) - len(known[a]) }) {
		if secret := known[mark]; redact.LooksRandom(secret) && strings.Contains(text, secret) {
			text, m.shown[mark] = strings.ReplaceAll(text, secret, mark), secret
		}
	}
	m.text = redact.Mask(text, func(secret string) string {
		secret = m.unmask(secret)
		mac := hmac.New(sha256.New, []byte(one.Key("secrets")))
		mac.Write([]byte(secret))
		mark := "[secret-" + hex.EncodeToString(mac.Sum(nil))[:10] + "]"
		m.shown[mark] = secret
		return mark
	})
	return m
}

func (one *session) maskFile(content []byte) masked {
	m := one.mask(string(content))
	one.secrets.mu.Lock()
	defer one.secrets.mu.Unlock()
	if one.secrets.known == nil {
		one.secrets.known = map[string]string{}
	}
	maps.Copy(one.secrets.known, m.shown)
	return m
}

func (m masked) unmask(text string) string {
	return marker.ReplaceAllStringFunc(text, func(mark string) string {
		return orElse(m.shown[mark], mark)
	})
}

func (m masked) find(text string) (spots []int) {
	var marks [][]int
	for _, at := range marker.FindAllStringIndex(m.text, -1) {
		if m.shown[m.text[at[0]:at[1]]] != "" {
			marks = append(marks, at)
		}
	}
	for from := 0; ; {
		at := strings.Index(m.text[from:], text)
		if at < 0 || text == "" {
			return spots
		}
		at += from
		end := at + len(text)
		for len(marks) > 0 && marks[0][1] <= at {
			marks = marks[1:]
		}
		cut := false
		for _, mark := range marks {
			if mark[0] >= end {
				break
			}
			cut = cut || mark[0] < at || mark[1] > end
		}
		if from = end; cut {
			from = at + 1
		} else {
			spots = append(spots, at)
		}
	}
}

const unknownSecret = "%s stands for a secret that this run has not seen in a file. Read the file that holds it first, or keep that part of the file as it is with edit_file"

func (p *place) restoreSecrets(before masked, text string) (string, error) {
	for _, hidden := range []string{redact.Mark, redact.KeyMark} {
		if strings.Contains(text, hidden) && !strings.Contains(before.text, hidden) {
			return "", fmt.Errorf("the text holds %s, which stands for a hidden secret and is not the content of a file. Leave that part as it is with edit_file, or take the text from the sandbox, where secrets show as [secret-…]. If the file really needs these words, write it with a command", hidden)
		}
	}
	p.secrets.mu.Lock()
	defer p.secrets.mu.Unlock()
	var missing string
	text = marker.ReplaceAllStringFunc(text, func(mark string) string {
		if secret := orElse(before.shown[mark], p.secrets.known[mark]); secret != "" {
			return secret
		}
		if !strings.Contains(before.text, mark) {
			missing = mark
		}
		return mark
	})
	if missing != "" {
		return "", fmt.Errorf(unknownSecret, missing)
	}
	return text, nil
}

var errSecretInCommand = errors.New("the command holds a [secret-…] marker, which only read_file, edit_file and write_file understand. A command sees the real file, so let it take the value from there")
