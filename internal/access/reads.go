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
	there, _, err := placeOf(ctx, slack, channel)
	if err != nil {
		return err
	}
	switch {
	case !there.known() || there["is_im"] || there["is_mpim"], !there.not("is_private") && channel != s.Channel:
		return &Denied{ChannelUnavailable}
	case !there.not("is_ext_shared", "is_org_shared", "is_pending_ext_shared") && channel != s.Channel:
		return &Denied{SharedElsewhere}
	case !there["is_member"]:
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
