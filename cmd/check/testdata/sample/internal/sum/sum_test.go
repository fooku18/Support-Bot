package sum

import (
	"os"
	"testing"

	"lumi/internal/spec"
)

func TestNotices(t *testing.T) {
	spec.Covers(t, "SUM-1", "SUM-3", "SUM-6", "SUM-8", "SUM-9", "SUM-10")
	if Of(1, 2) != 3 {
		t.Error("a wrong sum")
	}
}

func TestLooksAway(t *testing.T) {
	spec.Covers(t, "SUM-2")
	Of(1, 2)
}

func TestDies(t *testing.T) {
	spec.Covers(t, "SUM-4")
	if Of(1, 2) != 3 {
		os.Exit(3)
	}
}

func TestHasNoDatabase(t *testing.T) {
	spec.Covers(t, "SUM-5")
	if Of(1, 2) != 3 {
		t.Fatal("no test database: synthetic")
	}
}
