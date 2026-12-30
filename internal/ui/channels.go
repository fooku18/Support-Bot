package ui

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/access"
	"lumi/internal/settings"
)

func (u *UI) addChannels() {
	u.link(ofWorkspace, member, "Channels", "/workspaces/{team}/channels", "channels")
	u.on("GET /workspaces/{team}/channels", member, u.channels)
	u.on("POST /workspaces/{team}/channels/refresh", member, u.refreshChannels)
	u.on("POST /workspaces/{team}/channels/{channel}", member, u.turnChannel)
}

type channelRow struct {
	settings.Overview
	Stored, Inside bool
}

func (r channelRow) Shown() string { return cmp.Or(r.Name, r.ChannelID) }

func (r channelRow) Answers() bool { return r.Enabled && r.Inside && !r.Waits() }

func (r channelRow) Differences() []string {
	var out []string
	for _, d := range []struct {
		differs bool
		words   string
	}{
		{!r.AutoReplies, "No follow-ups"}, {r.NewThreads, "Answers new messages"}, {r.Instructions != "", "Own instructions"},
		{r.OwnModel, "Own model"}, {r.Tools == 0, "No tools"},
	} {
		if d.differs {
			out = append(out, d.words)
		}
	}
	return out
}

func (u *UI) channelRows(ctx context.Context, team string) ([]channelRow, listing, error) {
	stored, err := u.Settings.ChannelOverviews(ctx, team)
	if err != nil {
		return nil, listing{}, err
	}
	var on []string
	for _, c := range stored {
		if c.Enabled {
			on = append(on, c.ChannelID)
		}
	}
	list := u.directory.channels(ctx, team, on)
	rows := make([]channelRow, 0, len(stored)+len(list.Channels))
	for _, c := range stored {
		found, inside := list.find(c.ChannelID)
		if inside {
			c.Name, c.Private = found.Name, found.Private()
		}
		rows = append(rows, channelRow{c, true, inside || !list.Known()})
	}
	for _, c := range list.Channels {
		if !slices.ContainsFunc(stored, func(s settings.Overview) bool { return s.ChannelID == c.ID }) {
			rows = append(rows, channelRow{settings.Overview{Channel: settings.Channel{TeamID: team, ChannelID: c.ID, Name: c.Name, Private: c.Private(), Shared: c.Shared()}}, false, true})
		}
	}
	rank := func(r channelRow) int {
		switch {
		case r.Answers():
			return 0
		case r.Enabled:
			return 1
		case r.Inside:
			return 2
		}
		return 3
	}
	slices.SortStableFunc(rows, func(a, b channelRow) int {
		return cmp.Or(cmp.Compare(rank(a), rank(b)), strings.Compare(a.Shown(), b.Shown()))
	})
	return rows, list, nil
}

type channelsPage struct {
	Rows []channelRow
	List listing
}

func (u *UI) channels(v *visit) error {
	rows, list, err := u.channelRows(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	in, answers := 0, 0
	for _, r := range rows {
		if r.Inside {
			in++
		}
		if r.Answers() {
			answers++
		}
	}
	where := "none"
	if answers > 0 {
		where = strconv.Itoa(answers)
	}
	return v.show("channels", page{Title: "Channels", Sub: "The assistant is in " + count(in, "channel") + " and answers in " + where + ".", Data: channelsPage{rows, list}})
}

func (u *UI) refreshChannels(v *visit) error {
	u.directory.refresh(v.Context(), v.Workspace.TeamID)
	return v.redirect(v.base() + "/channels")
}

func (u *UI) turnChannel(v *visit) error {
	on := v.PostFormValue("enabled") == "true"
	if v.isDirect() {
		return u.turnedDirect(v, on)
	}
	back := v.PostFormValue("back")
	if err := u.turn(v.Context(), v.Actor(), v.Session.Admin, v.Workspace.TeamID, v.PathValue("channel"), on); err != nil {
		if back != "" {
			return v.again(err, u.channelSettings)
		}
		return v.again(err, u.channels)
	}
	to := v.channelBase() + "/settings"
	for _, tab := range v.links(ofChannel, v.inChannel()...) {
		if tab.Path == v.channelBase()+"/"+back {
			to = tab.Path
		}
	}
	return v.done(to, map[bool]string{true: "Channel turned on.", false: "Channel turned off."}[on])
}

func (u *UI) turn(ctx context.Context, actor string, admin bool, team, channel string, on bool) error {
	if !on {
		return u.Settings.TurnOff(ctx, actor, team, channel)
	}
	info, err := u.Guard.Present(ctx, team, channel)
	if _, denied := errors.AsType[*access.Denied](err); denied {
		return &refusal{http.StatusConflict, "The assistant is not in this channel, or the channel is archived. Invite it there with /invite; that turns the channel on."}
	}
	if err != nil {
		return err
	}
	if info.Shared() && !admin {
		return &refusal{http.StatusForbidden, "This channel is shared beyond the workspace. Only an administrator can turn it on."}
	}
	return u.Settings.TurnOn(ctx, actor, settings.Place{TeamID: team, ChannelID: channel, Name: info.Name, Private: info.Private(), Shared: info.Shared()})
}
