package access

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"time"

	"lumi/internal/slackapi"
	"lumi/internal/slackapi/write"
	"lumi/internal/slacktransport"
)

const (
	CrossPostOff       = "cross_post_disabled"
	SourceNotPublic    = "source_not_public"
	RequesterRefused   = "requester_not_allowed"
	SameChannel        = "same_channel"
	ChannelUnavailable = "channel_unavailable"
	ChannelShared      = "channel_shared"
	ChannelGeneral     = "channel_general"
	ChannelNotListed   = "channel_not_listed"
	ListUnavailable    = "list_unavailable"
	MissingScope       = "missing_scope"
)

const (
	WritePublic  = "chat:write.public"
	betweenPosts = 10 * time.Second
	wholeList    = 30 * time.Second
)

var (
	openFlags  = []string{"is_private", "is_archived"}
	aloneFlags = []string{"is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"}
)

const general = "is_general"

func public(p slackapi.Place) bool {
	return p.Not(openFlags...) && !p.Flags["is_im"] && !p.Flags["is_mpim"]
}

func ours(p slackapi.Place) error {
	switch {
	case !p.Not(aloneFlags...):
		return &Denied{ChannelShared}
	case !p.Not(general):
		return &Denied{ChannelGeneral}
	}
	return nil
}

func placeOf(ctx context.Context, slack *slackapi.Client, channel string) (slackapi.Place, error) {
	there, err := slack.Place(ctx, channel)
	if slacktransport.Code(err) == "channel_not_found" {
		return slackapi.Place{}, nil
	}
	return there, err
}

type Crossing struct {
	Subject
	Listed    bool
	Described bool
	guard     *Guard
	reuse     time.Duration
	own       []slackapi.Place
	listedAt  time.Time
}

func (g *Guard) Crossing(s Subject) *Crossing { return &Crossing{Subject: s, guard: g} }

type source struct {
	slack     *slackapi.Client
	writer    *write.Writer
	uninvited bool
}

func (c *Crossing) source(ctx context.Context) (source, error) {
	g := c.guard
	channel, token, err := g.check(ctx, c.Subject, c.reuse, c.reuse)
	if NotMember(err) {
		return source{}, &Denied{RequesterRefused}
	}
	if err != nil {
		return source{}, err
	}
	if !channel.CrossPost {
		return source{}, &Denied{CrossPostOff}
	}
	slack := slackapi.New(g.transport, token)
	if err := g.confirm("public source "+c.Team+" "+c.Channel, c.reuse, func() error {
		here, err := placeOf(ctx, slack, c.Channel)
		if err == nil && (!public(here) || !here.Not(aloneFlags...) || !here.Flags["is_member"]) {
			err = &Denied{SourceNotPublic}
		}
		return err
	}); err != nil {
		return source{}, err
	}
	if err := g.fullMember(ctx, c.Subject, c.reuse); NotFullMember(err) {
		return source{}, &Denied{RequesterRefused}
	} else if err != nil {
		return source{}, err
	}
	workspace, err := g.settings.Workspace(ctx, c.Team)
	c.reuse = betweenPosts
	return source{slack, write.New(g.transport, token), workspace.Allows(WritePublic)}, err
}

func (c *Crossing) to(ctx context.Context, from source, target string) (slackapi.Place, error) {
	if target == c.Channel {
		return slackapi.Place{}, &Denied{SameChannel}
	}
	if c.Listed {
		if err := c.list(ctx, from.slack); err != nil {
			return slackapi.Place{}, err
		}
		if i := slices.IndexFunc(c.own, func(p slackapi.Place) bool { return p.ID == target }); i >= 0 {
			return c.own[i], ours(c.own[i])
		}
		if c.Described {
			return slackapi.Place{}, &Denied{ChannelNotListed}
		}
	}
	there, err := placeOf(ctx, from.slack, target)
	if err != nil {
		return there, err
	}
	if !public(there) || there.Flags["is_read_only"] {
		return there, &Denied{ChannelUnavailable}
	}
	if err := ours(there); err != nil {
		return there, err
	}
	if !there.Flags["is_member"] && !from.uninvited {
		return there, &Denied{MissingScope}
	}
	return there, nil
}

func (c *Crossing) list(ctx context.Context, slack *slackapi.Client) error {
	at := c.guard.now()
	if !c.listedAt.IsZero() && at.Sub(c.listedAt) < betweenPosts {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, wholeList)
	defer cancel()
	all, err := slack.OwnPublic(ctx)
	for _, one := range all {
		if err == nil {
			err = whole(one)
		}
	}
	if err != nil {
		return fmt.Errorf("%w: %w", &Denied{ListUnavailable}, err)
	}
	c.own, c.listedAt = slices.DeleteFunc(all, func(p slackapi.Place) bool { return !public(p) }), at
	return nil
}

func whole(p slackapi.Place) error {
	if p.ID == "" || p.Name == "" {
		return fmt.Errorf("a channel has no ID or name")
	}
	for _, flag := range slices.Concat(openFlags, aloneFlags, []string{general}) {
		if _, known := p.Flags[flag]; !known {
			return fmt.Errorf("a channel lacks %s", flag)
		}
	}
	return nil
}

func (c *Crossing) Refused(ctx context.Context, targets []string) (why map[string]string, err error) {
	from, err := c.source(ctx)
	if err != nil {
		return nil, err
	}
	why = map[string]string{}
	for _, target := range targets {
		_, err := c.to(ctx, from, target)
		reason := reasonOf(err)
		if err != nil && (reason == "" || reason == ListUnavailable) {
			return nil, err
		}
		if err != nil {
			why[target] = reason
		}
	}
	return why, nil
}

func (c *Crossing) Post(ctx context.Context, target string, m Message) (string, error) {
	from, err := c.source(ctx)
	if err == nil {
		_, err = c.to(ctx, from, target)
	}
	if err == nil {
		err = c.stillOn(ctx)
	}
	if err != nil {
		return "", notPosted{err}
	}
	return from.writer.Post(context.WithoutCancel(ctx), m.params(Subject{Channel: target}))
}

func (c *Crossing) stillOn(ctx context.Context) error {
	channel, err := c.guard.settings.Channel(ctx, c.Team, c.Channel)
	if err == nil && !(channel.Enabled && channel.CrossPost) {
		err = &Denied{CrossPostOff}
	}
	return cmp.Or(err, ctx.Err())
}

func (c *Crossing) Found(ctx context.Context, most int, find func() []string) (allowed []slackapi.Place, err error) {
	from, err := c.source(ctx)
	if err != nil {
		return nil, err
	}
	for _, id := range find() {
		there, err := c.to(ctx, from, id)
		if IsDenied(err) || err == nil && there.Name == "" {
			continue
		}
		if err != nil {
			return nil, err
		}
		if allowed = append(allowed, slackapi.Place{ID: id, Name: there.Name}); len(allowed) == most {
			break
		}
	}
	return allowed, nil
}

func (c *Crossing) Own(ctx context.Context) ([]slackapi.Place, error) {
	from, err := c.source(ctx)
	if err == nil {
		err = c.list(ctx, from.slack)
	}
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(slices.Clone(c.own), func(p slackapi.Place) bool { return p.ID == c.Channel || ours(p) != nil }), nil
}
