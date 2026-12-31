package conversations

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestEachConversationHasARecord(t *testing.T) {
	t.Parallel()
	files, err := filepath.Glob("recorded/*.txt")
	if err != nil {
		t.Fatal(err)
	}
	for i, file := range files {
		files[i] = strings.TrimSuffix(filepath.Base(file), ".txt")
	}
	if slices.Sort(files); !slices.Equal(files, Names()) {
		t.Errorf("records of %q, conversations %q", files, Names())
	}
}

func TestWhatDiffersFromARecord(t *testing.T) {
	t.Parallel()
	recorded, now := "ada says:\n  hello\n\nsame\nold\n", "ada says:\n  hi\n\nsame\nnew\nnewer\n"
	if diff := Differs(recorded, recorded); diff != "" {
		t.Errorf("the same differs: %s", diff)
	}
	want := "line 2, after \"ada says:\":\n-  hello\n+  hi\nline 5, after \"same\":\n-old\n+new\n+newer\n"
	if diff := Differs(recorded, now); diff != want {
		t.Errorf("got\n%s\nwant\n%s", diff, want)
	}
}

func TestWhichMessageADecisionIsAbout(t *testing.T) {
	t.Parallel()
	for said, want := range map[string]bool{"May": true, "May\n[file one.txt]": true, "May I ask you something?": false, "Maybe": false, "In May": false} {
		if got := isAbout("May", said); got != want {
			t.Errorf("a decision about \"May\" is about %q: %v, want %v", said, got, want)
		}
	}
}
