package ui

import (
	"cmp"
	"time"

	"lumi/internal/settings"
)

type ignoredBot struct {
	ID, Name string
	Count    int
	Seen     time.Time
}

func (u *UI) ignoredBots(v *visit, team, channel string) ([]ignoredBot, error) {
	stored, err := u.Settings.IgnoredBots(v.Context(), team, channel, u.Now().Add(-settings.KeptIgnoredBots))
	if err != nil || len(stored) == 0 {
		return nil, err
	}
	ids := make([]string, 0, len(stored))
	for _, b := range stored {
		ids = append(ids, b.BotID)
	}
	named := u.directory.botNames(v.Context(), team, ids)
	out := make([]ignoredBot, 0, len(stored))
	for _, b := range stored {
		out = append(out, ignoredBot{b.BotID, cmp.Or(named[b.BotID], b.BotName), b.SeenCount, b.LastSeenAt})
	}
	return out, nil
}

func (u *UI) trustChannelBot(v *visit) error {
	added, err := u.Settings.TrustBotInChannel(v.Context(), v.Actor(), v.Workspace.TeamID, v.PathValue("channel"), v.PostFormValue("bot"))
	if err != nil {
		return v.again(err, u.channelSettings)
	}
	notice := "Trusted bot added for this channel."
	if !added {
		notice = "That bot is already trusted here."
	}
	return v.done(v.channelBase()+"/settings", notice)
}
