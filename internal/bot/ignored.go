package bot

import (
	"cmp"
	"context"
	"fmt"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/settings"
)

const (
	mostIgnoredWaiting = 64
	recordWithin       = 500 * time.Millisecond
	ignoredNamed       = 5
)

type ignoredSighting struct {
	team, channel, bot, name, messageTS string
	at                                  time.Time
}

func (b *Bot) noticeIgnored(d delivery, s access.Subject) {
	name := cmp.Or(d.Event.BotProfile.Name, d.Event.Username)
	select {
	case b.ignored <- ignoredSighting{s.Team, s.Channel, d.Event.BotID, name, s.Source, b.Now()}:
	default:
		b.Log.Warn("ignored bot not recorded", "reason", "queue_full", "bot", d.Event.BotID, "channel", s.Channel)
	}
}

func (b *Bot) RecordIgnored(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case seen := <-b.ignored:
			b.recordIgnored(ctx, seen)
		}
	}
}

func (b *Bot) recordIgnored(ctx context.Context, seen ignoredSighting) {
	limited, cancel := context.WithTimeout(ctx, recordWithin)
	defer cancel()
	if err := b.Settings.RecordIgnoredBot(limited, seen.team, seen.channel, seen.bot, seen.name, seen.messageTS, seen.at); err != nil && ctx.Err() == nil {
		b.Log.Warn("ignored bot not recorded", "bot", seen.bot, "channel", seen.channel, "error", err)
	}
}

func (b *Bot) ignoredLine(bots []settings.IgnoredBot) string {
	named := make([]string, 0, ignoredNamed)
	for _, one := range bots[:min(len(bots), ignoredNamed)] {
		if one.BotName == "" {
			named = append(named, one.BotID)
		} else {
			named = append(named, one.BotName+" ("+one.BotID+")")
		}
	}
	list := strings.Join(named, ", ")
	if more := len(bots) - len(named); more > 0 {
		list += fmt.Sprintf(" and %d more", more)
	}
	next := "Channel members can trust them in full settings (not guests)."
	if b.PublicURL == "" {
		next = "An operator must enable the settings pages before anyone can trust them."
	}
	return "Recently ignored bots that are not trusted here: " + list + ". " + next
}
