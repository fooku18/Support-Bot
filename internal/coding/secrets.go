package coding

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"regexp"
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

func (s *Service) mask(p *place, text string) masked {
	m := masked{shown: map[string]string{}}
	m.text = redact.Mask(text, func(secret string) string {
		secret = m.unmask(secret)
		mac := hmac.New(sha256.New, []byte(s.Key("secrets")))
		mac.Write([]byte(secret))
		mark := "[secret-" + hex.EncodeToString(mac.Sum(nil))[:10] + "]"
		m.shown[mark] = secret
		return mark
	})
	p.secrets.mu.Lock()
	defer p.secrets.mu.Unlock()
	if p.secrets.known == nil {
		p.secrets.known = map[string]string{}
	}
	maps.Copy(p.secrets.known, m.shown)
	return m
}

func (m masked) unmask(text string) string {
	return marker.ReplaceAllStringFunc(text, func(mark string) string {
		return orElse(m.shown[mark], mark)
	})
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
