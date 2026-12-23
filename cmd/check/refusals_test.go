//go:build linux

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func says(t *testing.T, what string, err error, want string) {
	t.Helper()
	switch {
	case want == "" && err != nil:
		t.Errorf("%s: %v", what, err)
	case want != "" && (err == nil || !strings.Contains(err.Error(), want)):
		t.Errorf("%s: %v, want %q", what, err, want)
	}
}

func TestWhatCountsAsAProof(t *testing.T) {
	t.Chdir("testdata/sample")
	all, err := experiments()
	if err != nil {
		t.Fatal(err)
	}
	building, running = make(slots, 1), make(slots, 1)
	verdicts := map[string]string{
		"SUM-1": "", "SUM-2": "still passes", "SUM-3": "does not compile", "SUM-4": "did not fail by itself", "SUM-5": "a reason of its own",
		"SUM-7": "no test claims it", "SUM-8": "0 times", "SUM-10": "no part of the program",
	}
	if len(all) != len(verdicts) {
		t.Fatalf("%d proofs, want %d", len(all), len(verdicts))
	}
	for _, e := range all {
		_, err := e.run()
		says(t, e.id, err, verdicts[e.id])
	}
}

func TestWhatASpecNeeds(t *testing.T) {
	t.Chdir("testdata/sample")
	err := checkSpecs()
	for _, want := range []string{"no test for SUM-7;", "no proof for SUM-6;", "the proof of SUM-8 is stale", "TestNotices claims SUM-9"} {
		says(t, "the specs", err, want)
	}
}

func TestWhatCountsAsPassed(t *testing.T) {
	t.Chdir("testdata/sample")
	for pkg, want := range map[string]string{
		"./internal/sum": "", "./cmd/skips": "a skipped test proves nothing", "./cmd/races": "--- the race\nWARNING: DATA RACE", "./e2e": "did not run",
		"./cmd/talks":  "--- cmd/talks TestTalks/aloud\ntalks_test.go:14: the reason\n--- cmd/talks TestTalks\nonly subtests failed, see above; the errors in the log they share:\n    talks_test.go:19: {\"level\":\"ERROR\",\"msg\":\"what went wrong\"}\n--- cmd/talks TestTalksForLong\ntalks_test.go:22: the reason, then\n",
		"./cmd/dies":   "--- cmd/dies\npanic: the reason",
		"./cmd/panics": "--- cmd/panics TestPanics\npanic: the reason",
	} {
		says(t, pkg, runTests(job{Packages: []string{pkg}}), want)
	}
}

func TestTheLastLineNamesWhatFailed(t *testing.T) {
	t.Chdir("testdata/sample")
	got := named("tests", runTests(job{Packages: []string{"./cmd/skips"}}))
	if want := "tests (go run ./cmd/check test ./cmd/skips -run '^(TestSkips)$')"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
}

func TestWhenAProofIsReplayed(t *testing.T) {
	dir := t.TempDir()
	if err := os.CopyFS(dir, os.DirFS("testdata/sample")); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	print := func() string {
		all, err := experiments()
		if err != nil {
			t.Fatal(err)
		}
		return all[0].fingerprint()
	}
	for _, c := range []struct {
		file    string
		replays bool
	}{
		{"internal/sum/sum.go", true}, {"internal/sum/sum_test.go", true}, {"e2e/runs_test.go", true}, {theJudge, true},
		{"internal/sum/other.go", false}, {"internal/sum/other_test.go", false}, {"internal/spec/spec.go", false},
	} {
		before := print()
		if err := os.MkdirAll(filepath.Dir(c.file), 0o755); err != nil {
			t.Fatal(err)
		}
		text, err := os.ReadFile(c.file)
		if err != nil {
			text = []byte("package sum\n")
		}
		if err := os.WriteFile(c.file, append(text, "\nvar _ = 1\n"...), 0o644); err != nil {
			t.Fatal(err)
		}
		if changed := print() != before; changed != c.replays {
			t.Errorf("a change of %s replays the proof: %v", c.file, changed)
		}
	}
}
