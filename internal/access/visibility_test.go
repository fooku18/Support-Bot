package access_test

import (
	"context"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/settings"
)

func TestWhoCanSeeAChannel(t *testing.T) {
	t.Parallel()
	closed := access.Visibility{Private: true, Shared: true}
	for name, c := range map[string]struct {
		flags  map[string]any
		stored settings.Place
		want   access.Visibility
	}{
		"public":                        {},
		"private":                       {flags: map[string]any{"is_private": true}, want: access.Visibility{Private: true}},
		"nobody says whether":           {flags: map[string]any{"is_private": nil}, want: access.Visibility{Private: true}},
		"private in the settings":       {stored: settings.Place{Private: true}, want: access.Visibility{Private: true}},
		"shared, and confirmed as such": {flags: map[string]any{"is_ext_shared": true}, stored: settings.Place{Shared: true}, want: access.Visibility{Shared: true}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := rig.New(t)
			const channel = "C0E2EC0002"
			r.Slack.AddChannel(fakeslack.Channel{ID: channel, Name: "other", Members: []string{fakeslack.BotUser, rig.Requester}, Flags: c.flags})
			c.stored.TeamID, c.stored.ChannelID, c.stored.Name = fakeslack.TeamID, channel, "other"
			r.Must(r.Settings.TurnOn(t.Context(), rig.Actor, c.stored))
			got, err := r.Guard.Visibility(t.Context(), access.Subject{Team: fakeslack.TeamID, Channel: channel, User: rig.Requester})
			if err != nil || got != c.want {
				t.Errorf("got %+v, %v", got, err)
			}
			got, err = r.Guard.Visibility(t.Context(), access.Subject{Team: fakeslack.TeamID, Channel: channel, User: rig.Outsider})
			if !access.IsDenied(err) || got != closed {
				t.Errorf("without access: %+v, %v", got, err)
			}
		})
	}
}

func TestTheVisibilityIsThatOfTheLastCheck(t *testing.T) {
	t.Parallel()
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "hello")
	sees := func(want bool) {
		t.Helper()
		if got, err := r.Guard.Visibility(t.Context(), s); err != nil || got.Private != want || got.Shared {
			t.Errorf("got %+v, %v", got, err)
		}
	}
	sees(false)
	r.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Private: true, Members: []string{fakeslack.BotUser, rig.Requester}})
	r.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Text: "still here"})
	s.Source = ""
	r.Clock.Advance(time.Minute)
	sees(true)
	if c, err := r.Settings.Channel(t.Context(), fakeslack.TeamID, rig.Channel); err != nil || c.Private {
		t.Errorf("the settings were changed: %+v, %v", c, err)
	}
}

func TestAnUnknownVisibilityIsClosed(t *testing.T) {
	t.Parallel()
	r := rig.New(t)
	guard := access.ForOperator(r.Settings, effect.New(r.DB, r.Clock.Now), r.Transport, r.Log, r.Clock.Now, func(context.Context, string, string) (settings.Channel, error) {
		return settings.Channel{}, nil
	})
	got, err := guard.Visibility(t.Context(), access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, User: rig.Requester})
	if err != nil || !got.Private || !got.Shared {
		t.Errorf("got %+v, %v", got, err)
	}
}
