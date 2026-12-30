package settings

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

type Budget struct {
	TeamID    string    `db:"team_id"`
	ChannelID string    `db:"channel_id"`
	USD       string    `db:"usd"`
	Month     time.Time `db:"month"`
	Spent     float64   `db:"spent"`
	Percent   float64   `db:"percent"`
	Measured  int       `db:"measured"`
	Priced    int       `db:"priced"`
	UsedUp    bool      `db:"used_up"`
}

func (b Budget) Ends() time.Time { return b.Month.AddDate(0, 1, 0) }

const (
	thisMonth = "date_trunc('month', now())"
	andSpent  = ` cross join lateral (select round(coalesce(sum(m.usd), 0)::numeric, 6) as spent, count(*) filter (where m.measured) as measured, count(m.usd) filter (where m.measured) as priced
		from (select usd, measured from model_requests where b.channel_id is null and team_id = b.team_id and at >= ` + thisMonth + `
			union all select usd, measured from model_requests where team_id = b.team_id and channel_id = b.channel_id and at >= ` + thisMonth + `) m) s`
	selectBudgets = "select b.team_id, coalesce(b.channel_id, '') as channel_id, coalesce(b.usd::text, '') as usd, " + thisMonth + `::date as month, s.spent, s.measured, s.priced,
		coalesce(case when b.usd > 0 then s.spent * 100 / b.usd when b.usd = 0 then 100 end, 0) as percent, coalesce(s.spent >= b.usd, false) as used_up from `
)

func (s *Store) Budgets(ctx context.Context) ([]Budget, error) {
	return db.All[Budget](ctx, s.db, selectBudgets+"budgets b"+andSpent+" order by b.team_id, b.channel_id nulls first")
}

func (s *Store) Budget(ctx context.Context, team, channel string) (Budget, error) {
	b, err := db.One[Budget](ctx, s.db, selectBudgets+`(select p.team_id, p.channel_id, b.usd from (
			select team_id, null as channel_id from workspaces where team_id = $1 and $2 = ''
			union all select team_id, channel_id from channels where team_id = $1 and channel_id = $2
		) p left join budgets b on b.team_id = p.team_id and b.channel_id is not distinct from p.channel_id) b`+andSpent, team, channel)
	if errors.Is(err, db.ErrNotFound) {
		return b, unknown("workspace or channel")
	}
	return b, err
}

type UsedUp struct{ OfChannel, Direct bool }

const startsAgain = " I can start new work again next month (UTC) or when an admin raises the budget."

func (u *UsedUp) Scope() string {
	switch {
	case u.Direct:
		return "direct_messages"
	case u.OfChannel:
		return "channel"
	}
	return "workspace"
}

func (u *UsedUp) Error() string {
	if u.Direct {
		return DirectName + " have used their monthly budget." + startsAgain
	}
	return "This " + u.Scope() + " has used its monthly budget." + startsAgain
}

func WithinBudget(ctx context.Context, q db.Querier, team, channel string) error {
	channel = Profile(channel)
	used := &UsedUp{}
	err := q.QueryRow(ctx, "select b.channel_id is not null from budgets b"+andSpent+" where b.team_id = $1 and (b.channel_id is null or b.channel_id = $2) and s.spent >= b.usd order by b.channel_id nulls last limit 1",
		team, channel).Scan(&used.OfChannel)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	used.Direct = used.OfChannel && channel == DirectID
	return used
}

var dollars = regexp.MustCompile(`^0*(\d{1,6}(\.\d{1,2})?|1000000(\.0{1,2})?)$`)

func readDollars(text string) (string, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return "", nil
	}
	amount := strings.TrimPrefix(text, "$")
	if !dollars.MatchString(amount) {
		return "", invalid("The budget must be an amount in US dollars such as 50 or 49.99, at most 1000000.")
	}
	return amount, nil
}

func (s *Store) SetBudget(ctx context.Context, actor, team, channel, usd string, seen *string) (bool, error) {
	amount, err := readDollars(usd)
	if err != nil {
		return false, err
	}
	return s.change(ctx, func(tx pgx.Tx) error {
		scope, place := "workspace", team
		tag, err := tx.Exec(ctx, "select 1 from workspaces where team_id = $1 for no key update", team)
		if err == nil && channel != "" {
			scope, place = "channel", target(team, channel)
			tag, err = tx.Exec(ctx, "select 1 from channels where team_id = $1 and channel_id = $2 for update", team, channel)
		}
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return unknown(scope)
		}
		var was, now string
		if err := tx.QueryRow(ctx, `select coalesce((select usd::text from budgets where team_id = $1 and channel_id is not distinct from nullif($2, '')), ''),
			coalesce(nullif($3, '')::numeric(9, 2)::text, '')`, team, channel, amount).Scan(&was, &now); err != nil {
			return err
		}
		if was == now {
			return errUnchanged
		}
		if seen != nil && *seen != was {
			return conflict("The budget changed in the meantime. Look at it again before you save.")
		}
		if _, err := tx.Exec(ctx, "delete from budgets where team_id = $1 and channel_id is not distinct from nullif($2, '')", team, channel); err != nil {
			return err
		}
		if now != "" {
			if _, err := tx.Exec(ctx, "insert into budgets (team_id, channel_id, usd) values ($1, nullif($2, ''), $3::numeric)", team, channel, now); err != nil {
				return err
			}
		}
		return Record(ctx, tx, actor, scope+".budget", place, map[string]any{"from": was, "to": now})
	})
}
