package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTheGateNamesWhatFailed(t *testing.T) {
	err := readResults(strings.NewReader(`{"Action":"output","Package":"lumi/internal/run","Test":"TestAnswer/late","Output":"waited in vain\n"}
{"Action":"fail","Package":"lumi/internal/run","Test":"TestAnswer/late"}
{"Action":"fail","Package":"lumi/internal/run","Test":"TestAnswer"}
{"Action":"pass","Package":"lumi/internal/run","Test":"TestOther"}
{"Action":"fail","Package":"lumi/internal/run","Test":"TestAn"}
{"Action":"fail","Package":"lumi/internal/run"}
{"Action":"build-output","ImportPath":"lumi/internal/ui [lumi/internal/ui.test]","Output":"undefined: page\n"}
{"Action":"build-fail","ImportPath":"lumi/internal/ui [lumi/internal/ui.test]"}
{"Action":"fail","Package":"lumi/internal/ui"}
{"Action":"skip","Package":"lumi/e2e","Test":"TestCoding"}
`)).problem(false)
	failed, ok := errors.AsType[testsFailed](err)
	if got := strings.Join(failed.names, ", "); !ok || got != "internal/run TestAnswer, internal/run TestAn, internal/ui, e2e TestCoding" {
		t.Errorf("names %q", got)
	}
	for _, want := range []string{"--- lumi/internal/run TestAnswer/late\nwaited in vain", "undefined: page", "a skipped test proves nothing", "go run ./cmd/check test ./e2e ./internal/run ./internal/ui -run '^(TestAn|TestAnswer|TestCoding)$'"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("no %q in\n%v", want, err)
		}
	}
}

func TestAProofIsRememberedForItsFiles(t *testing.T) {
	home := t.TempDir()
	for _, name := range []string{"LocalAppData", "XDG_CACHE_HOME", "HOME"} {
		t.Setenv(name, home)
	}
	check := func(want bool, prints ...string) {
		t.Helper()
		for _, print := range prints {
			if isProven(print) != want {
				t.Errorf("%s is proven: %v", print, !want)
			}
		}
	}
	check(false, "of one worktree")
	if err := errors.Join(rememberProven([]string{"of one worktree", "long ago"}), rememberProven([]string{"of another"})); err != nil {
		t.Fatal(err)
	}
	check(true, "of one worktree", "of another")
	old := time.Now().Add(-provenFor - time.Hour)
	if err := errors.Join(os.Chtimes(filepath.Join(provenDir(), "long ago"), old, old), rememberProven(nil)); err != nil {
		t.Fatal(err)
	}
	check(false, "long ago")
	check(true, "of one worktree")
}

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
