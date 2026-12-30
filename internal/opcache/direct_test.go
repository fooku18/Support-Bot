package opcache_test

import (
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func TestADirectMessageRecordsNoNote(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-13")
	b := newBench(t)
	b.DirectOn()
	own := b.Chat("D0E2EP0001", rig.Requester)
	for _, kind := range []string{run.Mention, run.Again, run.AgainReads} {
		if got := b.named(b.run(own.ID, own.User, kind)); got != reads {
			t.Errorf("%s has %q", kind, got)
		}
	}
}
