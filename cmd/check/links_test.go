package main

import (
	"errors"
	"os"
	"slices"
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
		"a.md":                     "leads to docs/a.md, which does not exist",
		"../a.md#old":              "names no heading of a.md",
		"#title":                   "names no heading of docs/b.md",
	} {
		if got := follow("docs/b.md", to); got != wrong {
			t.Errorf("%s: %q", to, got)
		}
	}
}

func TestNamesInTheTextExist(t *testing.T) {
	known := names{
		specs: map[string]string{"SUM-1": "specs/sum.md"}, prefixes: map[string]string{"SUM": "specs/sum.md"},
		decisions: []string{"D1"}, code: "func Of(a, b int) int",
	}
	for line, want := range map[string][]string{
		"SUM-1 as D1 says, in SHA-256, with `sum.Of(a)`": {"`sum` occurs in no code; name what does this now"},
		"SUM-2":         {"SUM-2 is not in specs/sum.md; name the requirement that holds now"},
		"see D2":        {"D2 is no decision in docs/decisions.md"},
		"`func` `Gone`": {"`Gone` occurs in no code; name what does this now"},
	} {
		if got := known.wrong("AGENTS.md", line); !slices.Equal(got, want) {
			t.Errorf("%s: %q", line, got)
		}
	}
	if got := known.wrong("docs/cutover.md", "`Gone`"); got != nil {
		t.Errorf("a page that names old things: %q", got)
	}
}
