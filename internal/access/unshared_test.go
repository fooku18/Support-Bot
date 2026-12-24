package access_test

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/render"
	"lumi/internal/spec"
)

func TestWhatIsForOursAloneIsDecidedRightBeforeThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-46")
	r := rig.New(t)
	r.Clock.StopAt(time.Now())
	s := r.Ask(rig.Requester, "", "hello")
	m := access.Message{Text: "hi", Blocks: []any{render.Section(render.Plain("for all"))}, Unshared: []any{render.Section(render.Plain("for us"))}}
	step := func(what, want string) {
		t.Helper()
		ts, err := r.Guard.Post(t.Context(), s, m)
		r.Must(err)
		if post, _ := r.Slack.Message(rig.Channel, ts); !strings.Contains(string(post.Blocks), want) {
			t.Errorf("%s: posted %s, want %q", what, post.Blocks, want)
		}
	}
	step("among ourselves", "for us")
	r.Slack.SetShared(rig.Channel, true)
	step("shared since the last check, which still counts", "for all")
	r.Slack.SetShared(rig.Channel, false)
	step("no longer shared", "for us")

	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	if _, err := r.Guard.Post(t.Context(), s, m); err == nil || !access.NothingPosted(err) || access.PostRefused(err) {
		t.Errorf("posted without an answer about the channel: %v", err)
	}
	if posts := len(r.Own(s.Thread)); posts != 3 {
		t.Errorf("%d posts", posts)
	}
}

func TestAnAnswerAboutTheChannelThatTookLongCountsForNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-5", "CMD-46")
	r := rig.New(t)
	r.Clock.StopAt(time.Now())
	s := r.Ask(rig.Requester, "", "hello")
	m := access.Message{Text: "hi", Blocks: []any{render.Section(render.Plain("for all"))}, Unshared: []any{render.Section(render.Plain("for us"))}}
	_, err := r.Guard.Post(t.Context(), s, access.Message{Text: "warm"})
	r.Must(err)
	members := func() int { return len(r.Slack.Calls("conversations.members")) }
	before := members()
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			r.Clock.Advance(6 * time.Second)
		}
		return nil
	})
	ts, err := r.Guard.Post(t.Context(), s, m)
	r.Must(err)
	if post, _ := r.Slack.Message(rig.Channel, ts); !strings.Contains(string(post.Blocks), "for all") {
		t.Errorf("an old answer about the channel counts: %s", post.Blocks)
	}
	if members() != before+1 {
		t.Errorf("the membership was asked for %d times after a long wait, want once", members()-before)
	}
}
