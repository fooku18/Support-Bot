package legacy

import (
	"context"
	"encoding/hex"
	"time"

	"lumi/internal/cron"
	"lumi/internal/settings"
)

const (
	inChannel  = " a join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id join installations i on i.team_id = a.team_id order by a.created_at, a.id"
	putTrigger = `insert into triggers (id, team_id, channel_id, kind, name, instructions, creator, enabled, created_at, cron, zone, next_run, secret)
		values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`
)

func (m *mover) takeWebhooks(ctx context.Context) error {
	n := 0
	err := m.each(ctx, "select a.id, a.team_id, a.channel_id, a.name, a.instructions, a.creator_user_id, a.enabled, a.created_at, a.secret_hash from channel_webhooks"+inChannel, func(scan scanner) error {
		var t settings.Trigger
		var created int64
		var hash string
		if err := scan(&t.ID, &t.TeamID, &t.ChannelID, &t.Name, &t.Instructions, &t.Creator, &t.Enabled, &created, &hash); err != nil {
			return err
		}
		secret, err := hex.DecodeString(hash)
		if err != nil {
			m.stays("The webhook %q of %s %s Create it again, its sender needs the new address.", t.Name, m.channel(t.TeamID, t.ChannelID), damaged)
			return nil
		}
		n++
		return m.put(ctx, putTrigger, t.ID, t.TeamID, t.ChannelID, settings.Webhook, t.Name, t.Instructions, t.Creator, t.Enabled, moment(created), "", "", nil, secret)
	})
	if n > 0 {
		m.comes("%s.", count(n, "webhook", "webhooks"))
		m.then("Keep ADMIN_PUBLIC_URL as it was, or give every sender of a webhook its new address.")
	}
	return err
}

func (m *mover) takeSchedules(ctx context.Context) error {
	n := 0
	err := m.each(ctx, "select a.id, a.team_id, a.channel_id, a.name, a.instructions, a.creator_user_id, a.enabled, a.created_at, a.cron, a.timezone, a.next_run_at from channel_schedules"+inChannel, func(scan scanner) error {
		var t settings.Trigger
		var created, at int64
		if err := scan(&t.ID, &t.TeamID, &t.ChannelID, &t.Name, &t.Instructions, &t.Creator, &t.Enabled, &created, &t.Cron, &t.Zone, &at); err != nil {
			return err
		}
		var next *time.Time
		if !m.known(t.Cron, t.Zone) {
			t.Enabled = false
			m.then("Give the schedule %q in %s another pattern and switch it on: this version cannot read %q in the zone %s, so it comes over switched off.", t.Name, m.channel(t.TeamID, t.ChannelID), t.Cron, t.Zone)
		} else if t.Enabled {
			due := moment(at)
			next = &due
		}
		n++
		return m.put(ctx, putTrigger, t.ID, t.TeamID, t.ChannelID, settings.Schedule, t.Name, t.Instructions, t.Creator, t.Enabled, moment(created), t.Cron, t.Zone, next, nil)
	})
	if n > 0 {
		m.comes("%s.", count(n, "schedule", "schedules"))
	}
	return err
}

func (m *mover) known(pattern, zone string) bool {
	schedule, err := cron.Parse(pattern, zone)
	if err != nil {
		return false
	}
	_, runs := schedule.Next(m.Now())
	return runs
}
