package bot

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/request"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

const (
	sharedNote = "This channel is shared beyond this workspace, so I stay off here until an administrator of this workspace turns me on."
	welcome    = `I'm on in this channel now, and everyone here can use me.
• Mention <@%[1]s> with a question. By default I also answer clear follow-ups in threads where I was mentioned.
• <@%[1]s> ` + "`!help`" + ` lists the tools this channel has and the ones it is missing.
• <@%[1]s> ` + "`!config`" + ` shows this channel's settings and changes when I answer, the model, effort and the channel instructions.
• A new channel starts with every tool this workspace has connected. Add or remove tools in the %[2]s.`

	invitationMayTake = 3 * time.Second
)

func (b *Bot) joined(ctx context.Context, id string, d delivery, botUser string) error {
	info, err := b.Guard.Present(ctx, d.TeamID, d.Event.Channel)
	if access.IsDenied(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Shared() {
		channel, err := b.Settings.Channel(ctx, d.TeamID, d.Event.Channel)
		if err != nil || channel.Enabled && channel.SharedConfirmed {
			return err
		}
		return b.announce(ctx, id, d, sharedNote)
	}
	inviter, thanks := d.Event.Inviter, ""
	if inviter == "" {
		inviter = "unknown"
	} else {
		thanks = fmt.Sprintf("Thanks for adding me, <@%s>. ", inviter)
	}
	place := settings.Place{TeamID: d.TeamID, ChannelID: d.Event.Channel, Name: info.Name, Private: info.IsPrivate}
	if err := b.Settings.TurnOn(ctx, "slack:"+d.TeamID+"/"+inviter, place); err != nil {
		return err
	}
	b.Log.Info("channel turned on by an invitation", "team", d.TeamID, "channel", d.Event.Channel)
	return b.announce(ctx, id, d, thanks+fmt.Sprintf(welcome, botUser, b.channelSettings(d.TeamID, d.Event.Channel)))
}

func (b *Bot) announce(ctx context.Context, id string, d delivery, text string) error {
	origin, _ := json.Marshal(map[string]string{"key": id})
	greeting := access.Message{Text: text, Metadata: &slackapi.Metadata{EventType: request.GreetingEvent, EventPayload: origin}}
	outcome, err := b.Effects.Once(ctx, effect.Effect{
		Key: id,
		Do: func(ctx context.Context) (any, error) {
			ts, err := b.Guard.Announce(ctx, d.TeamID, d.Event.Channel, greeting)
			if access.NothingPosted(err) {
				return nil, effect.NotDone(err)
			}
			return ts, err
		},
	})
	if outcome.State == effect.Uncertain {
		b.Log.Warn("unknown whether the greeting arrived; it is not repeated", "channel", d.Event.Channel, "error", err)
		return nil
	}
	return err
}

func (b *Bot) awaitInvitation(ctx context.Context, team, channel string) error {
	for deadline := time.Now().Add(invitationMayTake); ; {
		c, err := b.Settings.Channel(ctx, team, channel)
		if err != nil || c.Enabled || !time.Now().Before(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
