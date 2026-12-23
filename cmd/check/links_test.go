package main

import (
	"errors"
	"os"
	"testing"
)

func TestLinksLeadSomewhere(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := errors.Join(os.Mkdir("docs", 0o755), os.WriteFile("a.md", []byte("# Title\n## What's `new`, today?\n"), 0o644), os.WriteFile("docs/b.md", nil, 0o644)); err != nil {
		t.Fatal(err)
	}
	for to, wrong := range map[string]string{
		"../a.md":                  "",
		"../a.md#whats-new-today":  "",
		"b.md":                     "",
		"https://example.com/a.md": "",
		"c.md":                     "",
		"a.md":                     "leads to docs/a.md, which does not exist",
		"../a.md#old":              "names no heading of a.md",
		"#title":                   "names no heading of docs/b.md",
	} {
		if got := follow("docs/b.md", to, []string{"docs/c.md"}); got != wrong {
			t.Errorf("%s: %q", to, got)
		}
	}
}
