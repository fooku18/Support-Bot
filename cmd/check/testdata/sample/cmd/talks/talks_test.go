package talks

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestTalks(t *testing.T) {
	defer t.Log("nothing of its own")
	defer t.Log(`{"level":"ERROR","msg":"what went wrong"}`)
	t.Run("aloud", func(t *testing.T) {
		t.Error("the reason")
		for range 100 {
			fmt.Fprintln(os.Stderr, `time=1 level=INFO msg="more than the gate shows of one test"`)
		}
	})
}

func TestTalksForLong(t *testing.T) {
	t.Error("the reason, then" + strings.Repeat("\nmore than the gate shows of one test", 100))
}
