package access

import (
	"context"
	"slices"
	"strings"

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

const writePublic = "chat:write.public"

type place map[string]bool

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

func placeOf(ctx context.Context, slack *slackapi.Client, channel string) (place, error) {
	flags, err := slack.Flags(ctx, channel)
	if slacktransport.Code(err) == "channel_not_found" {
		return place{}, nil
	}
	return flags, err
}

func (g *Guard) Across(ctx context.Context, s Subject, target string) error {
	_, err := g.across(ctx, s, target)
	return err
}

func (g *Guard) across(ctx context.Context, s Subject, target string) (*write.Writer, error) {
	channel, token, err := g.check(ctx, s, 0, 0)
	if NotMember(err) {
		return nil, &Denied{RequesterRefused}
	}
	if err != nil {
		return nil, err
	}
	if !channel.CrossPost {
		return nil, &Denied{CrossPostOff}
	}
	slack := slackapi.New(g.transport, token)
	source, err := placeOf(ctx, slack, s.Channel)
	if err != nil {
		return nil, err
	}
	if !source.public() || !source.ours() || !source["is_member"] {
		return nil, &Denied{SourceNotPublic}
	}
	if err := g.fullMember(ctx, s, 0); NotFullMember(err) {
		return nil, &Denied{RequesterRefused}
	} else if err != nil {
		return nil, err
	}
	if target == s.Channel {
		return nil, &Denied{SameChannel}
	}
	there, err := placeOf(ctx, slack, target)
	if err != nil {
		return nil, err
	}
	workspace, err := g.settings.Workspace(ctx, s.Team)
	if err != nil {
		return nil, err
	}
	scopes := strings.Split(workspace.Scopes, ",")
	switch {
	case !there.public() || there["is_read_only"]:
		return nil, &Denied{ChannelUnavailable}
	case !there.ours():
		return nil, &Denied{ChannelShared}
	case !there.not("is_general"):
		return nil, &Denied{ChannelGeneral}
	case !there["is_member"] && workspace.Scopes != "" && !slices.Contains(scopes, writePublic):
		return nil, &Denied{MissingScope}
	}
	return write.New(g.transport, token), nil
}

func (g *Guard) PostAcross(ctx context.Context, s Subject, target string, m Message) (string, error) {
	w, err := g.across(ctx, s, target)
	if err != nil {
		return "", notPosted{err}
	}
	return w.Post(ctx, m.params(Subject{Channel: target}))
}
