package access_test

import (
	"net/url"
	"slices"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

func TestWhoMayUseTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-1", "ACC-6")
	for name, c := range map[string]struct {
		user    string
		prepare func(r *rig.Rig)
		reason  string
	}{
		"requester": {user: rig.Requester},
		"colleague": {user: rig.Colleague},
		"outsider":  {user: rig.Outsider, reason: "requester_not_in_channel"},
		"channel off": {user: rig.Requester, reason: "channel_not_enabled", prepare: func(r *rig.Rig) {
			r.Must(r.Settings.TurnOff(r.T.Context(), rig.Actor, fakeslack.TeamID, rig.Channel))
		}},
		"bot left": {user: rig.Requester, reason: "bot_not_in_channel", prepare: func(r *rig.Rig) {
			r.Slack.SetMembers(rig.Channel, rig.Requester)
		}},
		"on the second page of the members": {user: rig.Requester, prepare: func(r *rig.Rig) {
			r.Slack.SetMembers(rig.Channel, append(slices.Repeat([]string{fakeslack.BotUser}, 1000), rig.Requester)...)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			r := rig.New(t)
			if c.prepare != nil {
				c.prepare(r)
			}
			s := r.Ask(c.user, "", "hello")
			_, during := r.Guard.DuringRun(t.Context(), s)
			_, post := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"})
			want := ""
			if c.reason != "" {
				want = "access refused: " + c.reason
			}
			for what, err := range map[string]error{"during a run": during, "before a post": post} {
				got := ""
				if err != nil {
					got = err.Error()
				}
				if got != want || access.IsDenied(err) != (want != "") {
					t.Fatalf("%s: %q, want %q", what, got, want)
				}
			}
			if posted := len(r.Own(s.Thread)); (posted == 1) != (want == "") {
				t.Fatalf("%d posts", posted)
			}
		})
	}
}

func TestTheBotGreetsOnlyWhereItIsAMember(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-6")
	r := rig.New(t)
	if _, err := r.Guard.Announce(t.Context(), fakeslack.TeamID, rig.Channel, access.Message{Text: "hello"}); err != nil {
		t.Fatal(err)
	}
	r.Slack.SetMembers(rig.Channel, rig.Requester)
	if _, err := r.Guard.Announce(t.Context(), fakeslack.TeamID, rig.Channel, access.Message{Text: "hello again"}); !access.IsDenied(err) || !access.NothingPosted(err) {
		t.Errorf("got %v", err)
	}
	if posts := len(r.Slack.Calls("chat.postMessage")); posts != 1 {
		t.Errorf("%d posts", posts)
	}
}

func TestThreadWithoutItsFirstMessageIsClosed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-10")
	r := rig.New(t)
	root := r.Ask(rig.Colleague, "", "the question").Source
	s := r.Ask(rig.Requester, root, "hello")
	if _, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"}); err != nil {
		t.Fatal(err)
	}
	r.Slack.Delete(rig.Channel, root)
	r.Clock.Advance(time.Minute)
	_, during := r.Guard.DuringRun(t.Context(), s)
	_, post := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"})
	if !access.IsDenied(during) || !access.IsDenied(post) || len(r.Own(root)) != 1 {
		t.Fatalf("during a run: %v, before a post: %v, %d posts", during, post, len(r.Own(root)))
	}
}

func TestUnknownMembershipIsNoAccess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-7")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	_, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"})
	if err == nil || access.IsDenied(err) || !access.NothingPosted(err) {
		t.Fatalf("got %v; want an error that is no refusal and says that nothing was posted", err)
	}
	if len(r.Own(s.Thread)) != 0 {
		t.Fatal("posted without knowing the membership")
	}
	r.Slack.SetFault(nil)
	if _, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"}); err != nil {
		t.Fatal(err)
	}
}

func TestAccessIsCheckedAgainAfterSlackAskedToWait(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-5")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	go func() {
		for len(r.Slack.Calls("chat.postMessage")) == 0 {
			time.Sleep(time.Millisecond)
		}
		r.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
		r.Slack.SetFault(nil)
	}()
	_, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"})
	if slacktransport.RetryAfter(err) != time.Second || !access.NothingPosted(err) {
		t.Fatalf("got %v; want the time to wait, and that nothing was posted", err)
	}
	if len(r.Own(s.Thread)) != 0 {
		t.Fatal("posted on a check from before the wait")
	}
}

func TestHowLongAConfirmationHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-5", "ACC-9")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	asked := func() (int, int) {
		return len(r.Slack.Calls("conversations.members")), len(r.Slack.Calls("conversations.replies"))
	}
	expect := func(what string, members, sources int, do func() error) {
		t.Helper()
		m0, s0 := asked()
		r.Must(do())
		m1, s1 := asked()
		if m1-m0 != members || s1-s0 != sources {
			t.Fatalf("%s: asked for %d members and %d messages, want %d and %d", what, m1-m0, s1-s0, members, sources)
		}
	}
	during := func() error { _, err := r.Guard.DuringRun(t.Context(), s); return err }
	post := func() error { _, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"}); return err }
	expect("first check", 1, 1, during)
	expect("again at once", 0, 0, during)
	r.Clock.Advance(4 * time.Second)
	expect("post within 5 seconds", 0, 0, post)
	r.Clock.Advance(2 * time.Second)
	expect("post after 6 seconds", 1, 1, post)
	r.Clock.Advance(50 * time.Second)
	expect("run after 50 seconds", 0, 0, during)
	r.Clock.Advance(11 * time.Second)
	expect("run after 61 seconds", 1, 1, during)
	other := r.Ask(rig.Colleague, s.Thread, "me too")
	expect("another person", 1, 1, func() error { _, err := r.Guard.DuringRun(t.Context(), other); return err })
	r.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
	r.Clock.Advance(6 * time.Second)
	if posted, next := post(), during(); !access.IsDenied(posted) || !access.IsDenied(next) {
		t.Fatalf("after the requester left the post says %v, and the next call %v", posted, next)
	}
}
