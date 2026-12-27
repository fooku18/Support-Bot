package opcache

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/internal/spec"
)

func nested(depth int) string {
	return strings.Repeat("<!", depth) + "here" + strings.Repeat(">", depth)
}

func TestNestedBroadcastsTakeLinearTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-10")
	for text, want := range map[string]string{
		nested(1000):                      "here",
		"<" + nested(3) + ">":             "<here>",
		"<!<b>here>":                      "<!<b>here>",
		"> <!here> <!<!Channel|all>|x> <": "> here Channel <",
		"<!hereabouts> <!subteam^S1>":     "<!hereabouts> <!subteam^S1>",
		"<!<!here>abouts>":                "<!hereabouts>",
	} {
		if got := clean(text); got != want {
			t.Errorf("%.40s became %.40q, want %q", text, got, want)
		}
	}
	took := func(depth int) time.Duration {
		text, best := nested(depth), time.Hour
		for range 3 {
			best = min(best, patience.Work(func() { clean(text) }))
		}
		return best
	}
	if short, long := took(2_000), took(16_000); long > 20*short+20*time.Millisecond {
		t.Errorf("2,000 levels took %s, 16,000 took %s", short, long)
	}
}

func TestAnOversizedSummaryIsRefusedBeforeItIsCleaned(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-10")
	spec.Covers(t, "OPC-19")
	fits := "It is slow."
	for summary, want := range map[string]string{
		fits + strings.Repeat(" ", mostRaw-len(fits)):   "",
		fits + strings.Repeat(" ", mostRaw-len(fits)+1): "this one has 4097 bytes",
		nested(4000): "this one has 12004 bytes",
	} {
		n, _, err := input{Key: "service:checkout", Status: "investigating", Summary: summary}.entry(rights{}, "C0123456789")
		if want == "" {
			if err != nil || n.Summary != fits {
				t.Errorf("%d bytes became %q, %v", len(summary), n.Summary, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), want) || n.Summary != "" {
			t.Errorf("%d bytes became %q, %v; want a refusal with %q", len(summary), n.Summary, err, want)
		}
	}
}
