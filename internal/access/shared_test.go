package access_test

import (
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestASharedChannelIsServedOnceAnAdministratorAgreed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-11", "ACC-12")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	step := func(what string, change func(), served bool) {
		t.Helper()
		change()
		r.Clock.Advance(time.Minute)
		_, during := r.Guard.DuringRun(t.Context(), s)
		_, post := r.Guard.Post(t.Context(), s, access.Message{Text: "hi"})
		for when, err := range map[string]error{"during a run": during, "before a post": post} {
			if (err == nil) != served || access.SharedUnconfirmed(err) == served {
				t.Fatalf("%s, %s: %v", what, when, err)
			}
		}
		c, err := r.Settings.Channel(t.Context(), fakeslack.TeamID, rig.Channel)
		r.Must(err)
		if c.Waits() == served {
			t.Fatalf("%s: the settings say that it waits: %v", what, c.Waits())
		}
	}
	share := func(shared bool) func() { return func() { r.Slack.SetShared(rig.Channel, shared) } }
	confirm := func() {
		r.Must(r.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
	}
	step("among ourselves", func() {}, true)
	step("shared while it is on", share(true), false)
	step("confirmed", confirm, true)
	step("still shared", func() {}, true)
	step("no longer shared", share(false), true)
	step("shared again", share(true), false)
	if posts := len(r.Own(s.Thread)); posts != 4 {
		t.Errorf("%d posts", posts)
	}
	changes, err := r.Settings.Changes(t.Context(), 100)
	r.Must(err)
	seen := 0
	for _, c := range changes {
		if c.Action == "channel.shared" {
			seen++
		}
	}
	if seen != 3 {
		t.Errorf("the record has %d of 3 changes of the sharing", seen)
	}
}
