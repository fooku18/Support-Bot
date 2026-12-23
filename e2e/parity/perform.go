package parity

import (
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func Names() []string { return slices.Sorted(maps.Keys(Conversations())) }

func Record(t testing.TB, name string) string {
	t.Helper()
	text, err := os.ReadFile(filepath.Join("parity", "recorded", name+".txt"))
	if err != nil {
		t.Error(err)
	}
	return string(text)
}

func (s *Stage) Perform(t testing.TB, name string) string {
	t.Helper()
	p := s.cast(t, slices.Index(Names(), name), name)
	defer func() {
		if to := os.Getenv("E2E_TRANSCRIPTS"); to != "" {
			if err := os.WriteFile(filepath.Join(to, name+".txt"), []byte(p.Transcript()), 0o644); err != nil {
				t.Error(err)
			}
		}
	}()
	if !startsOff[name] {
		p.must(s.TurnOn(p.Channel, name))
	}
	Conversations()[name](p)
	return p.Transcript()
}

func Deliver(url, body string) (int, error) {
	r, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		return 0, err
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Forwarded-Proto", "https")
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		return 0, err
	}
	return res.StatusCode, res.Body.Close()
}
