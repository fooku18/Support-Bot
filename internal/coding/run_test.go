//go:build linux

package coding_test

import (
	"slices"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func TestAChangeMayLookThingsUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-17", "WEB-11")
	f := newFlow(t, func(asked) move { return says("hello") })
	root := f.mention(rig.Requester, "", "Hello.")
	f.posted(root, "hello")
	f.quiet(root)
	f.reply(rig.Requester, root, "what can you do?")
	rig.Eventually(t, "the second request", func() bool { return len(f.requests()) == 2 })
	f.quiet(root)
	f.says(planner(written))
	f.waits(f.mention(rig.Requester, "", "Please round the prices."))
	var may []int
	for _, q := range f.requests() {
		may = append(may, q.Searches)
	}
	if want := []int{1, 0, 1, 0}; !slices.Equal(may, want) {
		t.Errorf("a mention, a reply, a change before and after the clone may search %v times, want %v", may, want)
	}
}

func TestARunChangesCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-1", "SBX-16")
	f := newFlow(t, planner(written))
	root := f.mention(rig.Requester, "", "Please round the prices.")
	f.waits(root)
	f.reply(rig.Requester, root, "Confirm plan")
	f.posted(root, "changed")
	rig.Eventually(t, "the stored changes", func() bool { return f.count("checkouts where length(changes) = 40 and bundle is not null") == 1 })
	f.quiet(root)
	before := len(f.requests())
	f.says(func(asked) move { return says("read") })
	f.reply(rig.Requester, root, "what did you do?")
	f.posted(root, "read")
	if q := f.requests()[before]; !q.has("read_file") || q.has("write_file") || q.has("exec") {
		t.Errorf("a run that may change nothing has the tools%s", q.names())
	}
}
