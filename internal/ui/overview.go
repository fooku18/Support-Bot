package ui

import (
	"strings"

	"lumi/internal/crash"
	"lumi/internal/settings"
)

const recentChanges = 8

func (u *UI) addOverview() {
	u.link(everywhere, member, "Overview", "/", "overview")
	u.on("GET /{$}", member, u.overview)
}

type overviewPage struct {
	Workspaces []workspaceRow
	Attention  []attention
	Lately     lately
	Changes    []change
}

type workspaceRow struct {
	settings.Workspace
	Shown    string
	Channels int
	Answers  int
}

type attention struct{ Title, Detail, Path string }

func (u *UI) overview(v *visit) error {
	all, err := u.Settings.Workspaces(v.Context())
	if err != nil {
		return err
	}
	rows, needs, errs := make([]workspaceRow, len(all)), make([][]attention, len(all)), make([]error, len(all))
	var each crash.Group
	for i, w := range all {
		each.Go(func() { rows[i], needs[i], errs[i] = u.look(v, w) })
	}
	each.Wait()
	data := overviewPage{Workspaces: rows}
	for i := range all {
		if errs[i] != nil {
			return errs[i]
		}
		data.Attention = append(data.Attention, needs[i]...)
	}
	known, err := u.places(v)
	if err != nil {
		return err
	}
	budgets, err := u.budgets(v, known)
	if err != nil {
		return err
	}
	for _, b := range budgets {
		if b.UsedUp {
			used := " has used its monthly budget"
			if b.ChannelID == settings.DirectID {
				used = " have used their monthly budget"
			}
			data.Attention = append(data.Attention, attention{b.Place + used, b.Says() + " · the assistant starts nothing new there until " + day(b.Ends()), b.Path})
		}
	}
	if data.Lately, err = u.lately(v); err != nil {
		return err
	}
	if data.Changes, err = u.changes(v, recentChanges); err != nil {
		return err
	}
	return v.show("overview", page{Title: "Overview", Data: data})
}

func (u *UI) look(v *visit, w settings.Workspace) (workspaceRow, []attention, error) {
	row, base := workspaceRow{Workspace: w, Shown: shown(w)}, workspaces+"/"+w.TeamID
	var out []attention
	connections, err := u.Settings.Connections(v.Context(), w.TeamID)
	if err != nil {
		return row, nil, err
	}
	stateOf, err := u.states(v.Context(), connections)
	if err != nil {
		return row, nil, err
	}
	for _, c := range connections {
		if s := stateOf(c); s.Tone == "bad" || s.Detail != "" {
			out = append(out, attention{c.Label + ": " + strings.ToLower(s.Word), row.Shown + " · " + s.Detail, base + "/tools/" + c.ID})
		}
	}
	channels, _, err := u.channelRows(v.Context(), w.TeamID)
	if err != nil {
		return row, nil, err
	}
	for _, c := range channels {
		path := base + "/channels/" + c.ChannelID + "/settings"
		if c.Inside {
			row.Channels++
		}
		switch {
		case c.Answers():
			row.Answers++
		case c.Enabled && !c.Inside:
			out = append(out, attention{"The assistant is not in #" + c.Shown() + " any more", row.Shown + " · invite it again with /invite, or turn the channel off", path})
		case c.Waits():
			out = append(out, attention{"#" + c.Shown() + " waits for an administrator", row.Shown + " · it is shared with people outside the workspace", path})
		}
	}
	return row, out, nil
}
