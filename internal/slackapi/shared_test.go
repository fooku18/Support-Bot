package slackapi

import (
	"encoding/json"
	"testing"

	"lumi/internal/spec"
)

func TestAChannelCountsAsSharedUnlessSlackDeniesIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-10")
	for raw, want := range map[string]bool{
		`{"is_ext_shared":false,"is_pending_ext_shared":false,"is_org_shared":false}`: false,
		`{"is_ext_shared":true,"is_pending_ext_shared":false,"is_org_shared":false}`:  true,
		`{"is_ext_shared":false,"is_pending_ext_shared":true,"is_org_shared":false}`:  true,
		`{"is_ext_shared":false,"is_pending_ext_shared":false,"is_org_shared":true}`:  true,
		`{"is_ext_shared":false,"is_pending_ext_shared":false}`:                       true,
	} {
		var c Channel
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			t.Fatal(err)
		}
		if c.Shared() != want {
			t.Errorf("%s counts as shared: %v", raw, c.Shared())
		}
	}
}
