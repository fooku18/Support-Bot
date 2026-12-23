package ui

import (
	"cmp"
	"slices"
	"strings"

	"lumi/internal/settings"
)

func (u *UI) addTrustedBots() {
	const bots = "/workspaces/{team}/defaults/trusted-bots"
	u.addCard("defaults", "trustedbots", u.trustedBots)
	u.on("POST "+bots, admin, u.trustBot)
	u.on("POST "+bots+"/{id}/delete", admin, u.distrustBot)
}

type trustedBot struct{ ID, Name, Where string }

func (u *UI) trustedBots(v *visit) (any, error) {
	stored, err := u.Settings.TrustedBots(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	known, err := u.names(v, v.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(stored))
	for _, b := range stored {
		ids = append(ids, b.BotID)
	}
	named := u.directory.botNames(v.Context(), v.Workspace.TeamID, ids)
	out := make([]trustedBot, 0, len(stored))
	for _, b := range stored {
		where := make([]string, 0, len(b.Channels))
		for _, id := range b.Channels {
			where = append(where, known.of(id))
		}
		out = append(out, trustedBot{b.BotID, named[b.BotID], cmp.Or(strings.Join(where, ", "), "all channels")})
	}
	return out, nil
}

func (u *UI) editTrustedBots(v *visit, notice string, edit func([]settings.TrustedBot) []settings.TrustedBot) error {
	if _, err := u.Settings.EditTrustedBots(v.Context(), v.Actor(), v.Workspace.TeamID, edit); err != nil {
		return v.again(err, u.defaults)
	}
	return v.done(v.base()+"/defaults", notice)
}

func (u *UI) trustBot(v *visit) error {
	bot := settings.TrustedBot{BotID: strings.TrimSpace(v.PostFormValue("bot")), Everywhere: v.PostFormValue("everywhere") == "true"}
	bot.Channels = strings.FieldsFunc(v.PostFormValue("channels"), func(r rune) bool { return strings.ContainsRune(", \t\r\n", r) })
	return u.editTrustedBots(v, "Trusted bot added.", func(now []settings.TrustedBot) []settings.TrustedBot { return append(now, bot) })
}

func (u *UI) distrustBot(v *visit) error {
	return u.editTrustedBots(v, "Trusted bot removed.", func(now []settings.TrustedBot) []settings.TrustedBot {
		return slices.DeleteFunc(now, func(b settings.TrustedBot) bool { return b.BotID == v.PathValue("id") })
	})
}
