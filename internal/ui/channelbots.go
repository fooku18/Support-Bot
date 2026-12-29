package ui

import (
	"cmp"
	"context"
	"slices"
	"time"

	"lumi/internal/settings"
)

type ignoredBot struct {
	ID, Name string
	Count    int
	Seen     time.Time
}

type botTrustedHere struct {
	ID, Name   string
	Everywhere bool
}

type channelBots struct {
	Trusted []botTrustedHere
	Ignored []ignoredBot
	Locked  string
}

func (u *UI) channelBots(v *visit, team, channel string) (out channelBots, err error) {
	trusted, err := u.Settings.TrustedBots(v.Context(), team)
	if err != nil {
		return out, err
	}
	trusted = slices.DeleteFunc(trusted, func(b settings.TrustedBot) bool { return !b.Everywhere && !slices.Contains(b.Channels, channel) })
	ignored, err := u.Settings.IgnoredBots(v.Context(), team, channel, u.Now().Add(-settings.KeptIgnoredBots))
	if err != nil || len(trusted)+len(ignored) == 0 {
		return out, err
	}
	ids := make([]string, 0, len(trusted)+len(ignored))
	for _, b := range trusted {
		ids = append(ids, b.BotID)
	}
	for _, b := range ignored {
		ids = append(ids, b.BotID)
	}
	named := u.directory.botNames(v.Context(), team, ids)
	for _, b := range trusted {
		out.Trusted = append(out.Trusted, botTrustedHere{b.BotID, named[b.BotID], b.Everywhere})
	}
	for _, b := range ignored {
		out.Ignored = append(out.Ignored, ignoredBot{b.BotID, cmp.Or(named[b.BotID], b.BotName), b.SeenCount, b.LastSeenAt})
	}
	out.Locked, err = lockedBy(v.mayTrustBots())
	return out, err
}

func (v *visit) mayTrustBots() error {
	return v.mustBeFullMember(v.PathValue("channel"), "trusted bots")
}

func (u *UI) trustChannelBot(v *visit) error {
	return u.changeTrust(v, v.PostFormValue("bot"), u.Settings.TrustBotInChannel, "Trusted bot added for this channel.", "That bot is already trusted here.")
}

func (u *UI) distrustChannelBot(v *visit) error {
	return u.changeTrust(v, v.PathValue("id"), u.Settings.DistrustBotInChannel, "That bot is no longer trusted in this channel.", "Nothing changed.")
}

func (u *UI) changeTrust(v *visit, bot string, change func(ctx context.Context, actor, team, channel, bot string) (bool, error), done, unchanged string) error {
	err := v.mayTrustBots()
	changed := false
	if err == nil {
		changed, err = change(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), bot)
	}
	if err != nil {
		return v.again(err, u.channelSettings)
	}
	if !changed {
		done = unchanged
	}
	return v.done(v.channelBase()+"/settings", done)
}
