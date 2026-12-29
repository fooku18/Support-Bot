package slackapi

import (
	"encoding/json"
	"testing"
)

func TestAChannelCountsAsPrivateUnlessSlackDeniesIt(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]bool{
		`{"is_private":false}`: false,
		`{"is_private":true}`:  true,
		`{"is_private":null}`:  true,
		`{}`:                   true,
	} {
		var c Channel
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			t.Fatal(err)
		}
		if c.Private() != want {
			t.Errorf("%s counts as private: %v", raw, c.Private())
		}
	}
}
