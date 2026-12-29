package access_test

import (
	"fmt"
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

func ofTwo(blocks, text string) access.Message {
	return access.Message{Text: "text for all", Blocks: []any{render.Section(render.Plain("blocks for all"))}, Unshared: []any{render.Section(render.Plain(blocks))}, UnsharedText: text}
}

func TestAPrivateNoteForOursAloneIsDecidedRightBeforeThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-49")
	r := rig.New(t)
	r.Clock.StopAt(time.Now())
	s := r.Ask(rig.Requester, "", "hello")
	step := func(what, want string, m access.Message) {
		t.Helper()
		r.Must(r.Guard.Whisper(t.Context(), s, m))
		notes := r.Slack.Ephemerals(rig.Requester)
		last := notes[len(notes)-1]
		if got := last.Text + " / " + string(last.Blocks); !strings.Contains(last.Text, "text for "+want) || len(m.Blocks) > 0 && !strings.Contains(string(last.Blocks), "blocks for "+want) {
			t.Errorf("%s: told %s, want what is for %s", what, got, want)
		}
	}
	both, onlyText := ofTwo("blocks for us", "text for us"), access.Message{Text: "text for all", UnsharedText: "text for us"}
	step("among ourselves", "us", both)
	step("among ourselves, without blocks", "us", onlyText)
	r.Slack.SetShared(rig.Channel, true)
	step("shared since the last check, which still counts", "all", both)
	step("the same without blocks", "all", onlyText)
	for organization, want := range map[any]string{nil: "all", false: "us"} {
		r.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}, Flags: map[string]any{"is_ext_shared": false, "is_pending_ext_shared": false, "is_org_shared": organization}})
		step(fmt.Sprintf("Slack says %v about the organization", organization), want, both)
	}
	r.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}})

	slow := true
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" && slow {
			r.Clock.Advance(6 * time.Second)
		}
		return nil
	})
	step("an answer about the channel that took long", "all", both)
	slow = false
	step("a quick one", "us", both)

	told := len(r.Slack.Ephemerals(rig.Requester))
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	if err := r.Guard.Whisper(t.Context(), s, both); err == nil || !access.NothingPosted(err) || access.PostRefused(err) {
		t.Errorf("told without an answer about the channel: %v", err)
	}
	if now := len(r.Slack.Ephemerals(rig.Requester)); now != told {
		t.Errorf("%d private notes more", now-told)
	}
}

func TestTheSimplerFormOfAPrivateNoteIsDecidedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-49")
	for shared, want := range map[bool]string{false: "text for us", true: "text for all"} {
		r := rig.New(t)
		s := r.Ask(rig.Requester, "", "hello")
		flags := map[string]any{}
		r.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}, Flags: flags})
		r.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
			if method == "chat.postEphemeral" && p.Get("blocks") != "" {
				flags["is_ext_shared"] = shared
				return &fakeslack.Fault{Error: "invalid_blocks"}
			}
			return nil
		})
		m := ofTwo("blocks for us", "text for us")
		_, err := r.Guard.PostOnce(t.Context(), access.Post{Subject: s, Key: "note", Private: true, Forms: []access.Message{m, {Text: m.Text, UnsharedText: m.UnsharedText}}})
		r.Must(err)
		if told := r.Slack.Ephemerals(rig.Requester); len(told) != 1 || told[0].Text != want || len(told[0].Blocks) > 0 {
			t.Errorf("shared: %v: told %+v, want %s", shared, told, want)
		}
	}
}

func TestAPrivateNoteThatSlackPutsOffIsDecidedAnew(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-49")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postEphemeral" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	if err := r.Guard.Whisper(t.Context(), s, ofTwo("blocks for us", "text for us")); !access.NothingPosted(err) || access.PostRefused(err) {
		t.Errorf("put off by Slack: %v", err)
	}
	if n := len(r.Slack.Calls("chat.postEphemeral")); n != 1 {
		t.Errorf("sent %d times without a new look at the channel", n)
	}
}
