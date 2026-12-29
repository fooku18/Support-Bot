package legacy

import (
	"context"

	"lumi/internal/settings"
)

func (m *mover) takeSkills(ctx context.Context) error {
	n := 0
	if err := m.each(ctx, `select a.id, a.team_id, a.channel_id, a.slug, a.description, a.instructions, case when a.scope = 'all_channels' then 1 else 0 end, a.enabled, a.revision, a.updated_at
		from skills a join installations i on i.team_id = a.team_id left join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id
		where a.channel_id is null or c.channel_id is not null order by a.team_id, a.slug`, func(scan scanner) error {
		var k settings.Skill
		var channel *string
		var updated int64
		if err := scan(&k.ID, &k.TeamID, &channel, &k.Slug, &k.Description, &k.Instructions, &k.Everywhere, &k.Enabled, &k.Revision, &updated); err != nil {
			return err
		}
		n++
		return m.put(ctx, "insert into skills (id, team_id, channel_id, slug, description, instructions, everywhere, enabled, revision, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
			k.ID, k.TeamID, channel, k.Slug, k.Description, k.Instructions, k.Everywhere, k.Enabled, k.Revision, moment(updated))
	}); err != nil {
		return err
	}
	if n > 0 {
		m.comes("%s.", count(n, "skill", "skills"))
	}
	chosen := 0
	err := m.each(ctx, "select a.team_id, a.channel_id, a.skill_id from channel_skills"+ofChannels, func(scan scanner) error {
		var team, channel, skill string
		if err := scan(&team, &channel, &skill); err != nil {
			return err
		}
		chosen++
		return m.put(ctx, "insert into channel_skills (team_id, channel_id, skill_id) values ($1, $2, $3)", team, channel, skill)
	})
	if chosen > 0 {
		m.comes("%s.", count(chosen, "skill chosen for a channel", "skills chosen for channels"))
	}
	return err
}
