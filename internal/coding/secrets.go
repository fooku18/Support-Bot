package coding

import (
	"context"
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

	"lumi/internal/coding/depot"
	"lumi/internal/coding/plan"
	"lumi/internal/coding/publish"
	"lumi/internal/redact"
	"lumi/internal/sandbox"
)

var marker = regexp.MustCompile(`\[secret-[0-9a-f]{10}\]`)

type secrets struct {
	mu    sync.Mutex
	known map[string]string
	of    map[string]map[string]bool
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

func (one *session) maskFile(file string, content []byte) masked {
	m := one.mask(string(content))
	one.secrets.mu.Lock()
	defer one.secrets.mu.Unlock()
	if one.secrets.known == nil {
		one.secrets.known, one.secrets.of = map[string]string{}, map[string]map[string]bool{}
	}
	maps.Copy(one.secrets.known, m.shown)
	for mark := range m.shown {
		if one.secrets.of[mark] == nil {
			one.secrets.of[mark] = map[string]bool{}
		}
		one.secrets.of[mark][plan.Checkout(plan.Path(file))] = true
	}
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

const otherSecret = "%s stands for a secret of %s, and a secret stays in the project it belongs to. Let the code read the value from its configuration instead, and tell the user which name it needs there"

const unknownSecret = "%s stands for a secret that this run has not seen in a file. Read the file that holds it first, or keep that part of the file as it is with edit_file"

func (p *place) restoreSecrets(file string, before masked, text string) (string, error) {
	for _, hidden := range []string{redact.Mark, redact.KeyMark} {
		if strings.Contains(text, hidden) && !strings.Contains(before.text, hidden) {
			return "", fmt.Errorf("the text holds %s, which stands for a hidden secret and is not the content of a file. Leave that part as it is with edit_file, or take the text from the sandbox, where secrets show as [secret-…]. If the file really needs these words, write it with a command", hidden)
		}
	}
	p.secrets.mu.Lock()
	defer p.secrets.mu.Unlock()
	var missing, foreign string
	text = marker.ReplaceAllStringFunc(text, func(mark string) string {
		here := p.secrets.of[mark][plan.Checkout(plan.Path(file))]
		switch secret := orElse(before.shown[mark], p.secrets.known[mark]); {
		case secret != "" && (before.shown[mark] != "" || here):
			return secret
		case strings.Contains(before.text, mark):
		case secret != "":
			foreign = mark
		default:
			missing = mark
		}
		return mark
	})
	switch {
	case foreign != "":
		return "", fmt.Errorf(otherSecret, foreign, strings.Join(slices.Sorted(maps.Keys(p.secrets.of[foreign])), ", "))
	case missing != "":
		return "", fmt.Errorf(unknownSecret, missing)
	}
	return text, nil
}

var errSecretInCommand = errors.New("the command holds a [secret-…] marker, which only read_file, edit_file and write_file understand. A command sees the real file, so let it take the value from there")

const (
	mostNamed   = 20
	strayed     = "nothing was published: %s holds a secret of another project (%s holds it too). A secret stays in the project it belongs to: take it out, and let the code read the value from its configuration"
	unexplained = "nothing was published: values that look like secrets are new to the project:\n- %s\nTake a real credential out and let the code read it from its configuration. If a value is made up, for a test or an example, publish with the file and that reason in secrets; the merge request shows it"
)

func (one *session) hide(text string) string {
	return marker.ReplaceAllLiteralString(one.mask(text).text, redact.Mark)
}

func (one *session) newSecrets(ctx context.Context, c checkout, work *depot.Work, explained []explained) ([]publish.Deviation, error) {
	files := map[string][]string{}
	var lines []string
	err := work.Texts(ctx, func(file, text string) {
		if sandbox.Generated(file) {
			return
		}
		for _, secret := range one.mask(text).shown {
			line := slices.MaxFunc(strings.Split(strings.ReplaceAll(secret, "\r", ""), "\n"), func(a, b string) int { return len(a) - len(b) })
			if files[line] == nil {
				lines = append(lines, line)
			}
			if !slices.Contains(files[line], file) {
				files[line] = append(files[line], file)
			}
		}
	})
	if err == nil {
		lines, err = work.New(ctx, lines)
	}
	if err != nil {
		return nil, fmt.Errorf("nothing was published: the files could not be searched for secrets: %w", err)
	}
	var stand []string
	for _, line := range lines {
		stand = append(stand, files[line]...)
	}
	slices.Sort(stand)
	for _, line := range lines[:min(len(lines), mostNamed)] {
		found, err := one.references(ctx, line)
		if err != nil {
			return nil, err
		}
		if found.Count > 0 && found.Count == len(found.Files) {
			return nil, fmt.Errorf(strayed, files[line][0], found.Files[0])
		}
	}
	reasons := map[string]string{}
	for _, e := range explained {
		reasons[plan.Path(e.File)] = e.Reason
	}
	var out []publish.Deviation
	var open []string
	for _, file := range slices.Compact(stand) {
		reason := reasons[c.Name+"/"+file]
		if reason == "" {
			open = append(open, file)
		}
		out = append(out, publish.Deviation{File: file, Reason: one.hide(reason)})
	}
	if n := len(open); n > 0 {
		if n > mostNamed {
			open = append(open[:mostNamed], fmt.Sprintf("and %d more files", n-mostNamed))
		}
		return nil, fmt.Errorf(unexplained, strings.Join(open, "\n- "))
	}
	return out, nil
}
