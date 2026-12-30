package ui

import (
	"cmp"
	"context"
	"slices"
	"sync"
	"time"

	"lumi/internal/access"
	"lumi/internal/crash"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

const (
	keepList      = 10 * time.Minute
	askAgain      = time.Minute
	oneList       = 10 * time.Second
	keepName      = time.Hour
	allNames      = 2 * time.Second
	namesAtOnce   = 8
	unknownReason = "no answer"
)

type names map[string]string

func (n names) of(id string) string { return cmp.Or(n[id], id) }

func (u *UI) names(v *visit, team string) (names, error) {
	channels, err := u.Settings.Channels(v.Context(), team)
	if err != nil {
		return nil, err
	}
	connections, err := u.Settings.Connections(v.Context(), team)
	if err != nil {
		return nil, err
	}
	skills, err := u.Settings.Skills(v.Context(), team)
	if err != nil {
		return nil, err
	}
	out := names{settings.DirectID: settings.DirectName}
	for _, c := range connections {
		out[c.ID] = c.Label
	}
	for _, k := range skills {
		out[k.ID] = k.Slug
	}
	for _, c := range channels {
		if c.Name != "" {
			out[c.ChannelID] = "#" + c.Name
		}
	}
	for _, c := range u.directory.known(team).Channels {
		out[c.ID] = "#" + c.Name
	}
	return out, nil
}

type directory struct {
	guard *access.Guard
	now   func() time.Time
	mu    sync.Mutex
	lists map[string]listing
	names map[string]botName
}

type listing struct {
	Channels []slackapi.Channel
	At       time.Time
	Problem  string
	asked    time.Time
}

func (l listing) Known() bool { return !l.At.IsZero() }

func (l listing) find(channel string) (slackapi.Channel, bool) {
	i := slices.IndexFunc(l.Channels, func(c slackapi.Channel) bool { return c.ID == channel })
	if i < 0 {
		return slackapi.Channel{}, false
	}
	return l.Channels[i], true
}

type botName struct {
	name string
	at   time.Time
}

func newDirectory(guard *access.Guard, now func() time.Time) *directory {
	return &directory{guard: guard, now: now, lists: map[string]listing{}, names: map[string]botName{}}
}

func (d *directory) known(team string) listing {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.lists[team]
}

func (d *directory) channels(ctx context.Context, team string, on []string) listing {
	l := d.known(team)
	keep := keepList
	missing := slices.ContainsFunc(on, func(id string) bool { _, there := l.find(id); return !there })
	if l.Problem != "" || missing {
		keep = askAgain
	}
	if !l.asked.IsZero() && d.now().Sub(l.asked) < keep {
		return l
	}
	return d.refresh(ctx, team)
}

func (d *directory) refresh(ctx context.Context, team string) listing {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), oneList)
	defer cancel()
	at := d.now()
	var fresh []slackapi.Channel
	slack, err := d.guard.Slack(ctx, team)
	if err == nil {
		fresh, err = slack.OwnChannels(ctx)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.lists[team]
	l.asked = at
	if err != nil {
		if l.Problem = slacktransport.Code(err); l.Problem == "" {
			l.Problem = unknownReason
		}
	} else {
		l = listing{Channels: fresh, At: at, asked: at}
	}
	d.lists[team] = l
	return l
}

func (d *directory) forget(team string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.lists, team)
}

func (d *directory) botNames(ctx context.Context, team string, ids []string) map[string]string {
	ctx, cancel := context.WithTimeout(ctx, allNames)
	defer cancel()
	slack, err := d.guard.Slack(ctx, team)
	if err != nil {
		return nil
	}
	var all crash.Group
	slots := make(chan struct{}, namesAtOnce)
	for _, id := range ids {
		if _, known := d.botName(team, id); known {
			continue
		}
		all.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			name, err := slack.BotName(ctx, id)
			if err != nil && slacktransport.Code(err) == "" {
				return
			}
			d.mu.Lock()
			defer d.mu.Unlock()
			d.names[team+" "+id] = botName{cmp.Or(name, d.names[team+" "+id].name), d.now()}
		})
	}
	all.Wait()
	out := map[string]string{}
	for _, id := range ids {
		out[id], _ = d.botName(team, id)
	}
	return out
}

func (d *directory) botName(team, id string) (string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	n := d.names[team+" "+id]
	return n.name, !n.at.IsZero() && d.now().Sub(n.at) < keepName
}
