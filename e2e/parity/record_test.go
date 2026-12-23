package parity

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestEveryDifferenceIsDecided(t *testing.T) {
	t.Parallel()
	files, err := filepath.Glob("../../specs/*.md")
	if err != nil || len(files) == 0 {
		t.Fatal("no specs", err)
	}
	decided := map[string]bool{}
	for _, file := range files {
		text, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, id := range regexp.MustCompile(`(?m)^- \*\*([A-Z]{3}-\d+)\*\*`).FindAllStringSubmatch(string(text), -1) {
			decided[id[1]] = true
		}
		if strings.Contains(string(text), "\n## Dropped\n") {
			decided[strings.TrimSuffix(filepath.Base(file), ".md")] = true
		}
	}
	for _, d := range Decisions {
		if !decided[d.ID] {
			t.Errorf("no spec has %s: %s", d.ID, d.Why)
		}
	}
	for _, name := range Names() {
		record, err := os.ReadFile(filepath.Join("recorded", name+".txt"))
		if err != nil {
			t.Error(err)
			continue
		}
		for _, line := range Unexplained(string(record), func(id string) bool { return decided[id] }) {
			t.Errorf("%s has a difference that no spec explains: %s", name, line)
		}
	}
	kept, err := filepath.Glob("recorded/*.txt")
	if err != nil || len(kept) != len(Names()) {
		t.Errorf("%d records for %d conversations %v", len(kept), len(Names()), err)
	}
}

func TestARecordHoldsBothVersions(t *testing.T) {
	t.Parallel()
	was, is := "ada says:\n  hello\n\nsame\nold\n", "ada says:\n  hi\n\nsame\nnew\nnewer\n"
	record, open := Merge(was, is, "")
	if open != 2 || Baseline(record) != was || Now(record) != is {
		t.Fatalf("%d open\n%s", open, record)
	}
	explained := strings.Replace(record, "@ \n-  hello", "@ RUN-1: shorter\n-  hello", 1)
	record, open = Merge(was, "ada says:\n  hi\n\nsame\nnewest\n", explained)
	if open != 1 || !strings.Contains(record, "@ RUN-1: shorter\n-  hello\n+  hi\n") {
		t.Errorf("a reason is lost or outlives its difference: %d open\n%s", open, record)
	}
	known := func(id string) bool { return id == "RUN-1" }
	if left := Unexplained(record, known); len(left) != 1 {
		t.Errorf("unexplained: %q", left)
	}
	if left := Unexplained(explained, func(string) bool { return false }); len(left) != 2 {
		t.Errorf("a reason without a requirement counts: %q", left)
	}
	if diff := Differs(Now(explained), is); diff != "" {
		t.Error(diff)
	}
	if diff := Differs(is, was); !strings.Contains(diff, "-  hi\n+  hello\n") {
		t.Error(diff)
	}
}
