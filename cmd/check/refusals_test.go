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

func write(t *testing.T, name, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestWhatOnlySomePackagesMayUse(t *testing.T) {
	rules, err := os.ReadFile("../../boundaries.json")
	if err != nil {
		t.Fatal(err)
	}
	const token, program, post = `var _ = store.BotToken`, `import _ "os/exec"`, `const x = "chat.postMessage"`
	for _, c := range []struct{ file, code, want string }{
		{"internal/integrations/a/a.go", token, "a/a.go:2: only internal/settings, internal/access may use BotToken"},
		{"internal/access/a.go", token, ""},
		{"internal/integrations/a/a.go", program, "a/a.go:2: os/exec is not allowed here; "},
		{"internal/sandbox/daemon/a.go", program, ""},
		{"internal/progress/a.go", post, "progress/a.go:2: only internal/slackapi/write may use chat.postMessage, which access.Guard calls for the others"},
		{"internal/progress/a.go", `const x = "https://slack.com/api/reactions.add"`, "may use reactions.add"},
		{"internal/progress/a.go", `const x = "assistant.threads.setStatus"`, "may use assistant.threads.setStatus"},
		{"internal/progress/a.go", `const x = "conversations.join"`, "may use conversations.join"},
		{"internal/slackapi/write/a.go", post, ""},
		{"internal/slackapi/a.go", `var x = []string{"chat.getPermalink", "files.info", "reviews.open"}`, ""},
	} {
		t.Chdir(t.TempDir())
		write(t, "boundaries.json", string(rules))
		write(t, "cmd/a.go", "package main\n")
		write(t, "e2e/a.go", "package e2e\n")
		write(t, c.file, "package a\n"+c.code+"\n")
		says(t, c.file+" with "+c.code, checkBoundaries(), c.want)
	}
}

func TestWhatAMigrationMayNotDo(t *testing.T) {
	t.Chdir(t.TempDir())
	for text, want := range map[string]string{
		"alter table runs add column later text not null default '';\ncreate index on runs (later);\n": "",
		"alter table runs drop constraint runs_state_check;\n":                                         "",
		"alter table runs\n  drop column later;\n":                                                     "drop column",
		"Drop Table runs;\n":                              "Drop Table",
		"alter table runs rename to old;\n":               "rename",
		"truncate runs;\n":                                "truncate",
		"alter table runs alter column later type int;\n": "alter column",
		"alter table runs alter later type int;\n":        "alter later",
		"alter table runs drop later;\n":                  "drop later",
		"alter table runs drop if exists later;\n":        "drop if",
		"drop index runs_later;\n":                        "",
		"alter table runs add column renamed_at timestamptz, add column truncated boolean;\n": "",
	} {
		for name, want := range map[string]string{"0000_before.sql": "", firstThatOnlyAdds + "_after.sql": want} {
			write(t, "internal/db/migrations/"+name, text)
			bad, err := writers{}.check(nil)
			if err != nil {
				t.Fatal(err)
			}
			says(t, name+" with "+text, problems(bad), want)
			if err := os.Remove("internal/db/migrations/" + name); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestWhatIsNotPublic(t *testing.T) {
	t.Chdir(t.TempDir())
	if out, err := command("git", "init", "-q"); err != nil {
		t.Fatal(out)
	}
	for _, line := range []string{"", strings.Repeat("x", 5000) + " "} {
		write(t, "docs/answer.json", line+"C0"+"987654321\n")
		says(t, "a channel", checkPublic(), "docs/answer.json:1: C0"+"987654321 looks like a real Slack ID")
		write(t, "docs/answer.json", line+"glpat-"+strings.Repeat("a", 20)+"\n")
		says(t, "a token", checkPublic(), "docs/answer.json:1: looks like a credential")
	}
}

func TestWhatASpecNeeds(t *testing.T) {
	t.Chdir("testdata/sample")
	err := checkSpecs()
	for _, want := range []string{"no test for SUM-7;", "no proof for SUM-6;", "the proof of SUM-8 is stale", "TestNotices claims SUM-9"} {
		says(t, "the specs", err, want)
	}
}

func TestWhichNumbersARequirementMayHave(t *testing.T) {
	const three = "- **ABC-1** One.\n- **ABC-2** Two.\n- **ABC-4** Four.\n"
	const record = `{"ABC": {"highest": 4, "retired": [3]}}`
	for _, c := range []struct{ what, spec, record, want string }{
		{"a complete record", three, record, ""},
		{"a new requirement", three + "- **ABC-5** Five.\n", record, "specs/abc.md: ABC-5 is above the highest number 4 of specs/numbers.json; raise it to 5"},
		{"a retired number", three + "- **ABC-3** Another.\n", record, "specs/abc.md: ABC-3 is retired; take the next free number, ABC-5"},
		{"a deleted requirement", "- **ABC-1** One.\n- **ABC-4** Four.\n", record, "specs/numbers.json: ABC-2 is in no spec; record it as retired"},
		{"the highest one deleted", "- **ABC-1** One.\n- **ABC-2** Two.\n", record, "specs/numbers.json: ABC-4 is in no spec; record it as retired"},
		{"a retired number while higher ones are taken", three + "- **ABC-3** Another.\n- **ABC-5** Five.\n", `{"ABC": {"highest": 4, "retired": [3, 6]}}`, "ABC-3 is retired; take the next free number, ABC-7"},
		{"a retired number below a new one", three + "- **ABC-3** Another.\n- **ABC-5** Five.\n", record, "ABC-3 is retired; take the next free number, ABC-6"},
		{"a retired number above the highest", three, `{"ABC": {"highest": 4, "retired": [3, 6]}}`, "specs/numbers.json: ABC-6 is retired and above the highest number 4; raise it to 6"},
		{"a prefix without a record", three, `{}`, `specs/numbers.json: no record of ABC, the prefix of specs/abc.md; add "ABC": {"highest": 4, "retired": [3]}`},
		{"a removed capability", three, `{"ABC": {"highest": 4, "retired": [3]}, "XYZ": {"highest": 2, "retired": [1, 2]}}`, ""},
		{"a removed capability with open numbers", three, `{"ABC": {"highest": 4, "retired": [3]}, "XYZ": {"highest": 3, "retired": [2]}}`, "specs/numbers.json: no spec has the prefix XYZ; retire its numbers 1, 3 too or restore the spec"},
		{"a spec that takes the prefix of a removed one", "- **ABC-1** Another.\n", `{"ABC": {"highest": 2, "retired": [1, 2]}}`, "specs/abc.md: ABC-1 is retired; take the next free number, ABC-3"},
		{"a misspelled field", three, `{"ABC": {"highest": 4, "retried": [3]}}`, `specs/numbers.json: json: unknown field "retried"`},
	} {
		t.Chdir(t.TempDir())
		write(t, "specs/abc.md", c.spec)
		write(t, "specs/numbers.json", c.record)
		_, bad, err := readSpecs()
		if err == nil {
			err = problems(bad)
		}
		says(t, c.what, err, c.want)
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
		text, err := os.ReadFile(c.file)
		if err != nil {
			text = []byte("package sum\n")
		}
		write(t, c.file, string(text)+"\nvar _ = 1\n")
		if changed := print() != before; changed != c.replays {
			t.Errorf("a change of %s replays the proof: %v", c.file, changed)
		}
	}
}
