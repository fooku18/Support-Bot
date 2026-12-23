package ui

import "lumi/internal/settings"

func (u *UI) addNotes() {
	const notes = "/workspaces/{team}/channels/{channel}/notes"
	u.link(ofChannel, member, "Notes", notes, "")
	u.on("GET "+notes, member, u.notes)
}

type noteRow struct {
	settings.Note
	By string
}

func (u *UI) notes(v *visit) error {
	return u.showChannel(v, "notes", func(p *channelPage) error {
		var err error
		if p.Locked, err = v.lockedOut("read its notes"); err != nil || p.Locked != "" {
			return err
		}
		all, err := u.Settings.Notes(v.Context(), p.TeamID, p.ChannelID)
		if err != nil {
			return err
		}
		authors := make([]string, len(all))
		for i, n := range all {
			authors[i] = n.ConfirmedBy
		}
		person := u.people(v.Context(), p.TeamID, authors)
		for _, n := range all {
			p.Notes = append(p.Notes, noteRow{n, person(n.ConfirmedBy)})
		}
		return nil
	})
}
