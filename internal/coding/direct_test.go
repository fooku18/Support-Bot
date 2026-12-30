//go:build linux

package coding_test

import (
	"context"
	"slices"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestADirectMessageHasNoWorkOnCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-14")
	f := newFlow(t, suggests)
	f.DirectOn()
	_, err := f.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, settings.DirectID, map[string]string{gitlabtool.Kind.Name: f.gitlab})
	f.Must(err)
	own := f.Chat("D0E2EP0001", rig.Requester)
	answer := own.Posted(own.Say("", "Why is the price wrong?"), "Price rounds down")
	if offers(answer) {
		t.Error("the answer offers a change")
	}
	seen := f.requests()
	if len(seen) == 0 {
		t.Fatal("no model was asked")
	}
	for _, q := range seen {
		for _, one := range append(slices.Clone(q.Tools), q.Findable...) {
			if slices.Contains([]string{"offer_change", "propose_plan", "clone_repository", "read_file", "grep", "list_files", "find_references", "exec", "write_file"}, one.Name) {
				t.Errorf("the model has %s", one.Name)
			}
		}
	}
	if n := f.count("plans") + f.count("sandboxes") + f.count("offers"); n != 0 {
		t.Errorf("%d traces of work on code", n)
	}
}
