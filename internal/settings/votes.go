package settings

import (
	"context"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const (
	Helpful    = "up"
	NotHelpful = "down"
	Unneeded   = "unneeded"
)

type Reason struct{ Key, Label string }

var Reasons = []Reason{
	{"wrong", "Wrong or outdated"},
	{"incomplete", "Incomplete or too shallow"},
	{"missed", "Didn't answer the question"},
	{"unclear", "Too long or hard to follow"},
	{Unneeded, "No answer needed"},
	{"other", "Other"},
}

func ReasonLabel(key string) (label string, ok bool) {
	i := slices.IndexFunc(Reasons, func(r Reason) bool { return r.Key == key })
	if i < 0 {
		return "", false
	}
	return Reasons[i].Label, true
}

func SaveVote(ctx context.Context, tx pgx.Tx, run, user, vote, reason string) error {
	_, err := tx.Exec(ctx, `insert into votes (run_id, user_id, vote, reason) select id, $2, $3, $4 from runs where id = $1 for key share on conflict (run_id, user_id) do update
		set vote = excluded.vote, voted_at = now(), reason = case when excluded.vote = 'up' or excluded.reason <> '' then excluded.reason else votes.reason end`, run, user, vote, reason)
	return err
}

type VotedAnswer struct {
	RunID      string         `db:"run_id"`
	TeamID     string         `db:"team_id"`
	ChannelID  string         `db:"channel_id"`
	ThreadTS   string         `db:"thread_ts"`
	AnswerTS   string         `db:"answer_ts"`
	Model      string         `db:"model"`
	Effort     string         `db:"effort"`
	Helpful    int            `db:"helpful"`
	NotHelpful int            `db:"not_helpful"`
	Reasons    map[string]int `db:"reasons"`
	VotedAt    time.Time      `db:"voted_at"`
}

func (s *Store) VotedAnswers(ctx context.Context, most int) ([]VotedAnswer, error) {
	return db.All[VotedAnswer](ctx, s.db, `with counted as (
			select run_id, reason, count(*) filter (where vote = 'up') as helpful, count(*) filter (where vote = 'down') as not_helpful, max(voted_at) as voted_at from votes group by run_id, reason
		) select r.id as run_id, r.team_id, r.channel_id, r.thread_ts, r.answer_ts, r.model, r.effort, sum(c.helpful)::int as helpful, sum(c.not_helpful)::int as not_helpful,
			coalesce(json_object_agg(c.reason, c.not_helpful) filter (where c.reason <> ''), '{}') as reasons, max(c.voted_at) as voted_at
		from counted c join runs r on r.id = c.run_id group by r.id order by max(c.voted_at) desc, r.id limit $1`, most)
}
