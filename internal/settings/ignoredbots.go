package settings

import (
	"cmp"
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

type IgnoredBot struct {
	BotID      string    `db:"bot_id"`
	BotName    string    `db:"bot_name"`
	LastSeenAt time.Time `db:"last_seen_at"`
	SeenCount  int       `db:"seen_count"`
}

const (
	KeptIgnoredBots           = 30 * 24 * time.Hour
	mostIgnoredBotsPerChannel = 20
	maxBotNameRunes           = 80
	recordLockTimeout         = "200ms"
)

const trustedHere = "exists (select 1 from trusted_bots t where t.team_id = i.team_id and t.bot_id = i.bot_id and (t.everywhere or i.channel_id = any(t.channels)))"

var messageTime = regexp.MustCompile(`^[0-9]{10,12}\.[0-9]{6}$`)

type sighting struct {
	BotName    string    `db:"bot_name"`
	LastSeenAt time.Time `db:"last_seen_at"`
	MessageTS  string    `db:"last_message_ts"`
	SeenCount  int       `db:"seen_count"`
}

func newSighting(name, messageTS string, now time.Time) sighting {
	seen := sighting{BotName: botName(name), LastSeenAt: now, SeenCount: 1}
	if messageTime.MatchString(messageTS) {
		seen.MessageTS = messageTS
		if sent := time.UnixMicro(micros(messageTS)); sent.Before(now) {
			seen.LastSeenAt = sent
		}
	}
	return seen
}

func micros(messageTS string) int64 {
	n, _ := strconv.ParseInt(strings.Replace(messageTS, ".", "", 1), 10, 64)
	return n
}

func botName(given string) string {
	runes := []rune(strings.Join(strings.Fields(control.ReplaceAllString(strings.ToValidUTF8(given, ""), "")), " "))
	return strings.TrimSpace(string(runes[:min(len(runes), maxBotNameRunes)]))
}

func (s sighting) before(other sighting) bool {
	if s.MessageTS != "" && other.MessageTS != "" {
		return micros(s.MessageTS) < micros(other.MessageTS)
	}
	return s.LastSeenAt.Before(other.LastSeenAt)
}

func (s sighting) after(was sighting) sighting {
	latest, earlier := s, was
	if s.before(was) {
		latest, earlier = was, s
	}
	latest.BotName = cmp.Or(latest.BotName, earlier.BotName)
	if earlier.LastSeenAt.After(latest.LastSeenAt) {
		latest.LastSeenAt = earlier.LastSeenAt
	}
	latest.SeenCount = was.SeenCount + 1
	return latest
}

func (s *Store) RecordIgnoredBot(ctx context.Context, team, channel, bot, name, messageTS string, now time.Time) error {
	seen, expired := newSighting(name, messageTS, now), now.Add(-KeptIgnoredBots)
	if !botID.MatchString(bot) || seen.LastSeenAt.Before(expired) {
		return nil
	}
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "set local lock_timeout = '"+recordLockTimeout+"'"); err != nil {
			return err
		}
		if wanted, err := ignores(ctx, tx, team, channel, bot); err != nil || !wanted {
			return err
		}
		was, err := db.One[sighting](ctx, tx, "select bot_name, last_seen_at, last_message_ts, seen_count from ignored_bots where team_id = $1 and channel_id = $2 and bot_id = $3 for update", team, channel, bot)
		switch {
		case errors.Is(err, db.ErrNotFound):
		case err != nil:
			return err
		case was.LastSeenAt.Before(expired):
		case seen.MessageTS != "" && seen.MessageTS == was.MessageTS:
			return nil
		default:
			seen = seen.after(was)
		}
		if _, err := tx.Exec(ctx, `insert into ignored_bots (team_id, channel_id, bot_id, bot_name, last_seen_at, last_message_ts, seen_count) values ($1, $2, $3, $4, $5, $6, $7)
			on conflict (team_id, channel_id, bot_id) do update set bot_name = excluded.bot_name, last_seen_at = excluded.last_seen_at, last_message_ts = excluded.last_message_ts, seen_count = excluded.seen_count`,
			team, channel, bot, seen.BotName, seen.LastSeenAt, seen.MessageTS, seen.SeenCount); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `delete from ignored_bots where team_id = $1 and channel_id = $2 and bot_id not in
			(select bot_id from ignored_bots where team_id = $1 and channel_id = $2 order by last_seen_at desc, bot_id limit $3)`, team, channel, mostIgnoredBotsPerChannel)
		return err
	})
}

func ignores(ctx context.Context, tx pgx.Tx, team, channel, bot string) (bool, error) {
	var self string
	var enabled bool
	err := tx.QueryRow(ctx, "select bot_id from workspaces where team_id = $1 for share", team).Scan(&self)
	if err == nil {
		err = tx.QueryRow(ctx, "select enabled from channels where team_id = $1 and channel_id = $2 for update", team, channel).Scan(&enabled)
	}
	if errors.Is(err, db.ErrNotFound) {
		return false, nil
	}
	if err != nil || !enabled || bot == self {
		return false, err
	}
	trusted, err := trusts(ctx, tx, team, channel, bot)
	return !trusted, err
}

func (s *Store) IgnoredBots(ctx context.Context, team, channel string, since time.Time) ([]IgnoredBot, error) {
	return db.All[IgnoredBot](ctx, s.db, "select bot_id, bot_name, last_seen_at, seen_count from ignored_bots i where team_id = $1 and channel_id = $2 and last_seen_at >= $3 and not "+trustedHere+
		" order by last_seen_at desc, bot_id limit $4", team, channel, since, mostIgnoredBotsPerChannel)
}

func forgetTrusted(ctx context.Context, tx pgx.Tx, team string) error {
	_, err := tx.Exec(ctx, "delete from ignored_bots i where team_id = $1 and "+trustedHere, team)
	return err
}

func ForgetIgnoredBots(ctx context.Context, d *db.DB, now time.Time) error {
	_, err := d.Exec(ctx, "delete from ignored_bots where ctid in (select ctid from ignored_bots where last_seen_at < $1 for update skip locked)", now.Add(-KeptIgnoredBots))
	return err
}
