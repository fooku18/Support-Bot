package legacy

import "context"

func (m *mover) takeBudgets(ctx context.Context) error {
	n := 0
	err := m.each(ctx, `select a.team_id, null as channel_id, a.monthly_cents from workspace_budgets a join installations i on i.team_id = a.team_id
		union all select a.team_id, a.channel_id, a.monthly_cents from channel_budgets`+ofChannels, func(scan scanner) error {
		var team string
		var channel *string
		var cents int64
		if err := scan(&team, &channel, &cents); err != nil {
			return err
		}
		n++
		return m.put(ctx, "insert into budgets (team_id, channel_id, usd) values ($1, $2, $3::bigint / 100.0)", team, channel, cents)
	})
	if n > 0 {
		m.comes("%s. What was spent this month counts.", count(n, "monthly budget", "monthly budgets"))
	}
	return err
}
