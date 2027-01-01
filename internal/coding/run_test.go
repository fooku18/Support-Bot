//go:build linux

package coding_test

import (
	"slices"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestWhatGitLabStartsSearchesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-17", "WCH-16", "MEN-3")
	b := newBench(t)
	for kind, want := range map[string]int{run.Mention: 1, run.Repair: 0, run.Comment: 0} {
		b.run.Kind = kind
		offered, err := b.svc.Offer(t.Context(), b.run, settings.Channel{})
		b.Must(err)
		if offered.Searches != want || len(offered.Tools) == 0 {
			t.Errorf("%s: %d searches in a step beside %d tools, want %d", kind, offered.Searches, len(offered.Tools), want)
		}
	}
}

func TestAChangeMayLookThingsUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-17", "WEB-11")
	f := newFlow(t, func(asked) move { return says("hello") })
	root := f.Mention(rig.Requester, "", "Hello.")
	f.Posted(root, "hello")
	f.quiet(root)
	f.Say(rig.Requester, root, "what can you do?")
	rig.Eventually(t, "the second request", func() bool { return len(f.requests()) == 2 })
	f.quiet(root)
	f.says(planner(written))
	f.Posted(f.Mention(rig.Requester, "", "Please round the prices in group/app."), "changed")
	var may []int
	for _, q := range f.requests() {
		may = append(may, q.Searches)
	}
	if want := []int{1, 0, 1, 0, 0, 0}; !slices.Equal(may, want) {
		t.Errorf("a mention, a reply, a change before and after the clone and while it works may search %v times, want %v", may, want)
	}
}

func TestARunChangesCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-1", "SBX-16")
	f := newFlow(t, planner(written))
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.Posted(root, "changed")
	rig.Eventually(t, "the stored changes", func() bool { return f.count("checkouts where length(changes) = 40 and bundle is not null") == 1 })
	f.quiet(root)
	before := len(f.requests())
	f.says(func(asked) move { return says("read") })
	f.Say(rig.Requester, root, "<@"+rig.Colleague+"> what did it do?")
	f.Posted(root, "read")
	if q := f.requests()[before]; !q.has("read_file") || q.has("write_file") || q.has("exec") {
		t.Errorf("a run that may change nothing has the tools%s", q.names())
	}
}
