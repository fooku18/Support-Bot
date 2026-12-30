package access_test

import (
	"net/url"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/spec"
)

const chat = "D0E2EP0001"

func TestWhoMayUseADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-3", "DIR-4", "DIR-5")
	flags := func(edit map[string]any) func(r *rig.Rig) {
		return func(r *rig.Rig) {
			r.Slack.AddChannel(fakeslack.Channel{ID: chat, Direct: true, Members: []string{rig.Requester, fakeslack.BotUser}, Flags: edit})
		}
	}
	person := func(u fakeslack.User) func(r *rig.Rig) {
		return func(r *rig.Rig) {
			u.ID, u.Name = rig.Requester, "requester"
			r.Slack.AddUser(u)
		}
	}
	const stranger = "direct_message_of_somebody_else"
	const noMember = "requester_not_full_member"
	for name, c := range map[string]struct {
		prepare func(r *rig.Rig)
		reason  string
	}{
		"their own": {},
		"turned off": {reason: "channel_not_enabled", prepare: func(r *rig.Rig) {
			r.Must(r.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, "direct"))
		}},
		"guest":                   {reason: noMember, prepare: person(fakeslack.User{Guest: true})},
		"deactivated":             {reason: noMember, prepare: person(fakeslack.User{Deleted: true})},
		"of another organization": {reason: noMember, prepare: person(fakeslack.User{Team: "T0E2EOTHER"})},
		"app":                     {reason: noMember, prepare: person(fakeslack.User{Bot: true})},
		"no word that it is one":  {reason: stranger, prepare: flags(map[string]any{"is_im": nil})},
		"it is none":              {reason: stranger, prepare: flags(map[string]any{"is_im": false})},
		"no word whose it is":     {reason: stranger, prepare: flags(map[string]any{"user": nil})},
		"of somebody else":        {reason: stranger, prepare: flags(map[string]any{"user": rig.Colleague})},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := rig.New(t)
			r.DirectOn()
			own := r.Chat(chat, rig.Requester)
			s := own.Ask("", "hello")
			if c.prepare != nil {
				messages := r.Slack.Thread(chat, s.Thread)
				c.prepare(r)
				if len(messages) != 1 {
					t.Fatalf("%d messages", len(messages))
				}
			}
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
					t.Errorf("%s: %q, want %q", what, got, want)
				}
			}
			if posted := len(own.Own(s.Thread)); (posted == 1) != (want == "") {
				t.Errorf("%d posts", posted)
			}
			r.Must(r.Guard.Tell(t.Context(), s, "a notice"))
			if told := len(r.Slack.Ephemerals(rig.Requester)); (told == 1) != (c.reason != stranger) {
				t.Errorf("%d private notices", told)
			}
		})
	}
}

func TestHowLongAConfirmationOfADirectMessageHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-4")
	r := rig.New(t)
	r.DirectOn()
	own := r.Chat(chat, rig.Requester)
	s := own.Ask("", "hello")
	_, err := r.Guard.DuringRun(t.Context(), s)
	r.Must(err)
	r.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Guest: true})
	if _, err := r.Guard.DuringRun(t.Context(), s); err != nil {
		t.Errorf("right after the check: %v", err)
	}
	r.Clock.Advance(6 * time.Second)
	if _, err := r.Guard.DuringRun(t.Context(), s); err != nil {
		t.Errorf("a tool call six seconds later: %v", err)
	}
	if _, err := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"}); !access.NotFullMember(err) {
		t.Errorf("a post six seconds later: %v", err)
	}
	r.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester"})
	r.Clock.Advance(2 * time.Minute)
	_, err = r.Guard.DuringRun(t.Context(), s)
	r.Must(err)
	r.Must(r.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, "direct"))
	if _, err := r.Guard.DuringRun(t.Context(), s); !access.NotEnabled(err) {
		t.Errorf("a tool call after they were turned off: %v", err)
	}
}

func TestADirectMessageSlackDoesNotDescribeIsUnknown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-4", "DIR-5")
	r := rig.New(t)
	r.DirectOn()
	s := r.Chat(chat, rig.Requester).Ask("", "hello")
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	if _, err := r.Guard.DuringRun(t.Context(), s); err == nil || access.IsDenied(err) {
		t.Errorf("a check that failed says %v", err)
	}
	if err := r.Guard.Tell(t.Context(), s, "a notice"); err == nil || len(r.Slack.Ephemerals(rig.Requester)) != 0 {
		t.Errorf("without a check a notice was sent: %v", err)
	}
}
