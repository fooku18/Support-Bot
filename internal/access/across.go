package access

import (
	"context"
	"slices"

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
	MissingScope       = "missing_scope"
)

const WritePublic = "chat:write.public"

type place map[string]bool

func (p place) known() bool { return len(p) > 0 }

func (p place) not(flags ...string) bool {
	return !slices.ContainsFunc(flags, func(name string) bool {
		on, known := p[name]
		return on || !known
	})
}

func (p place) public() bool {
	return p.not("is_private", "is_archived") && !p["is_im"] && !p["is_mpim"]
}

func (p place) ours() bool {
	return p.not("is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared")
}

func placeOf(ctx context.Context, slack *slackapi.Client, channel string) (there place, name string, err error) {
	name, flags, err := slack.Flags(ctx, channel)
	if slacktransport.Code(err) == "channel_not_found" {
		return place{}, "", nil
	}
	return flags, name, err
}

type source struct {
	Subject
	slack     *slackapi.Client
	writer    *write.Writer
	uninvited bool
}

func (g *Guard) source(ctx context.Context, s Subject) (source, error) {
	channel, token, err := g.check(ctx, s, 0, 0)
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
	here, _, err := placeOf(ctx, slack, s.Channel)
	if err != nil {
		return source{}, err
	}
	if !here.public() || !here.ours() || !here["is_member"] {
		return source{}, &Denied{SourceNotPublic}
	}
	if err := g.fullMember(ctx, s, 0); NotFullMember(err) {
		return source{}, &Denied{RequesterRefused}
	} else if err != nil {
		return source{}, err
	}
	workspace, err := g.settings.Workspace(ctx, s.Team)
	return source{s, slack, write.New(g.transport, token), workspace.Allows(WritePublic)}, err
}

func (from source) to(ctx context.Context, target string) (name string, err error) {
	if target == from.Channel {
		return "", &Denied{SameChannel}
	}
	there, name, err := placeOf(ctx, from.slack, target)
	if err != nil {
		return "", err
	}
	switch {
	case !there.public() || there["is_read_only"]:
		return "", &Denied{ChannelUnavailable}
	case !there.ours():
		return "", &Denied{ChannelShared}
	case !there.not("is_general"):
		return "", &Denied{ChannelGeneral}
	case !there["is_member"] && !from.uninvited:
		return "", &Denied{MissingScope}
	}
	return name, nil
}

func (g *Guard) across(ctx context.Context, s Subject, target string) (*write.Writer, error) {
	from, err := g.source(ctx, s)
	if err == nil {
		_, err = from.to(ctx, target)
	}
	return from.writer, err
}

func (g *Guard) Across(ctx context.Context, s Subject, target string) error {
	_, err := g.across(ctx, s, target)
	return err
}

func (g *Guard) PostAcross(ctx context.Context, s Subject, target string, m Message) (string, error) {
	w, err := g.across(ctx, s, target)
	if err != nil {
		return "", notPosted{err}
	}
	return w.Post(ctx, m.params(Subject{Channel: target}))
}

type destination struct{ ID, Name string }

func (g *Guard) Destinations(ctx context.Context, s Subject, most int, find func() []string) (allowed []destination, err error) {
	from, err := g.source(ctx, s)
	if err != nil {
		return nil, err
	}
	for _, id := range find() {
		name, err := from.to(ctx, id)
		if IsDenied(err) || err == nil && name == "" {
			continue
		}
		if err != nil {
			return nil, err
		}
		if allowed = append(allowed, destination{id, name}); len(allowed) == most {
			break
		}
	}
	return allowed, nil
}
