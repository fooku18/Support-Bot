//go:build linux

package daemon_test

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lumi/internal/sandbox"
	"lumi/internal/spec"
)

func (b *bench) attach(id, name, content string) (string, error) {
	b.t.Helper()
	out, err := sandbox.Upload[sandbox.Attached](b.t.Context(), b.c, "attachment", sandbox.Attachment{ID: id, Name: name}, func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(content)), nil })
	return strings.TrimPrefix(out.Path, b.root+"/.attachments/"), err
}

func (b *bench) attached() string {
	b.t.Helper()
	all, err := os.ReadDir(filepath.Join(b.root, ".attachments"))
	b.must(err)
	var names []string
	for _, e := range all {
		names = append(names, e.Name())
	}
	return strings.Join(names, " ")
}

func TestAFileOfTheThreadStaysInItsFolder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-46")
	b := newBench(t, map[string]string{"a.txt": "one\n"})
	for name, want := range map[string]string{
		"prices.csv":                       "F1-prices.csv",
		"../../app/a.txt":                  "F1-..-..-app-a.txt",
		"..":                               "F1-..",
		"":                                 "F1-file",
		"Preise für März (neu)\n.csv":      "F1-Preise-f-r-M-rz-neu-.csv",
		"$(touch x);' \".csv":              "F1--touch-x-.csv",
		strings.Repeat("a", 300) + ".csv":  "F1-" + strings.Repeat("a", 146) + ".csv",
		strings.Repeat("../", 60) + "x.sh": "F1-" + strings.Repeat("..-", 60)[180-146:] + "x.sh",
	} {
		got, err := b.attach("F1", name, "rows of "+name)
		if err != nil || got != want || b.attached() != want {
			t.Errorf("%q is at %q, want %q; the folder has %q, %v", name, got, want, b.attached(), err)
		}
		if raw, err := os.ReadFile(filepath.Join(b.root, ".attachments", want)); err != nil || string(raw) != "rows of "+name {
			t.Errorf("%q holds %q, %v", name, raw, err)
		}
	}
	for _, id := range []string{"", "../F1", "F1/..", "f1", "F1-x", strings.Repeat("F", 41)} {
		if _, err := b.attach(id, "x", "x"); !sandbox.Is(err, sandbox.Invalid) {
			t.Errorf("the ID %q gives %v", id, err)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(b.root, ".lumi", "incoming-*")); len(left) > 0 {
		t.Errorf("left behind: %q", left)
	}
}

func TestAFileOfTheThreadIsOnlyRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-46")
	b := newBench(t, map[string]string{"a.txt": "one\n"})
	for _, content := range []string{"first\n", "second\n", "second\n"} {
		name, err := b.attach("F2", "b.csv", content)
		b.must(err)
		if c := b.run("cat ../.attachments/" + name); string(c.Output) != content || c.Exit != 0 {
			t.Errorf("a command reads %q, exit %d", c.Output, c.Exit)
		}
	}
	_, err := b.attach("F22", "c.csv", "other")
	b.must(err)
	for _, change := range []string{
		"echo x >> ../.attachments/F2-b.csv", "rm -f ../.attachments/F2-b.csv", "echo x > ../.attachments/F2-c.csv", "chmod 666 ../.attachments/F2-b.csv",
		"mv ../.attachments ../moved", "mv ../.attachments/F2-b.csv a.txt", "ln -s /etc/passwd ../.attachments/F3-x",
	} {
		if c := b.run(change); c.Exit == 0 {
			t.Errorf("a command can %s", change)
		}
	}
	if got := b.attached(); got != "F2-b.csv F22-c.csv" {
		t.Errorf("the folder has %q", got)
	}
	tree, err := sandbox.Call[sandbox.Tree](t.Context(), b.c, "tree", sandbox.Name{Name: "app"})
	if err != nil || tree.Changed {
		t.Errorf("the file counts as a change: %+v, %v", tree, err)
	}
	if raw, err := os.ReadFile(filepath.Join(b.root, ".attachments", "F2-b.csv")); err != nil || !bytes.Equal(raw, []byte("second\n")) {
		t.Errorf("the file holds %q, %v", raw, err)
	}
}
