package access

import (
	"context"

	"lumi/internal/slackapi"
)

const (
	SharedElsewhere   = "shared_channel"
	BotNotThere       = "bot_not_member"
	RequesterNotThere = "requester_not_member"
)

func (g *Guard) Readable(ctx context.Context, s Subject, channel string) error {
	token, err := g.settings.BotToken(ctx, s.Team)
	if err != nil {
		return err
	}
	slack := slackapi.New(g.transport, token)
	there, err := placeOf(ctx, slack, channel)
	if err != nil {
		return err
	}
	switch {
	case len(there.Flags) == 0 || there.Flags["is_im"] || there.Flags["is_mpim"], !there.Not("is_private") && channel != s.Channel:
		return &Denied{ChannelUnavailable}
	case !there.Not("is_ext_shared", "is_org_shared", "is_pending_ext_shared") && channel != s.Channel:
		return &Denied{SharedElsewhere}
	case !there.Flags["is_member"]:
		return &Denied{BotNotThere}
	case g.operator != nil:
		return nil
	}
	in, err := slack.IsMember(ctx, channel, s.User)
	if err != nil {
		return err
	}
	if !in {
		return &Denied{RequesterNotThere}
	}
	return nil
}
