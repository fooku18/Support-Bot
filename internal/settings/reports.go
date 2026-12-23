package settings

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const LongestReport = 3000

type Report struct {
	ID        int64     `db:"id"`
	TeamID    string    `db:"team_id"`
	ChannelID string    `db:"channel_id"`
	ThreadTS  string    `db:"thread_ts"`
	SourceTS  string    `db:"source_ts"`
	UserID    string    `db:"user_id"`
	Text      string    `db:"text"`
	CreatedAt time.Time `db:"created_at"`
}

func SaveReport(ctx context.Context, tx pgx.Tx, r Report) error {
	r.Text = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(r.Text)
	switch {
	case strings.TrimSpace(r.Text) == "":
		return invalid("Write your feedback first.")
	case utf8.RuneCountInString(r.Text) > LongestReport:
		return invalid("Feedback can be at most %d characters.", LongestReport)
	case control.MatchString(r.Text):
		return invalid("Feedback cannot contain control characters other than tab and newline.")
	}
	tag, err := tx.Exec(ctx, "insert into feedback_reports (team_id, channel_id, thread_ts, source_ts, user_id, text) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
		r.TeamID, r.ChannelID, r.ThreadTS, r.SourceTS, r.UserID, r.Text)
	if err == nil && tag.RowsAffected() == 0 {
		return conflict("This feedback was already sent. Send `!feedback` again to add more.")
	}
	return err
}

func (s *Store) Reports(ctx context.Context, most, skip int) ([]Report, error) {
	return db.All[Report](ctx, s.db, "select id, team_id, channel_id, thread_ts, source_ts, user_id, text, created_at from feedback_reports order by id desc limit $1 offset $2", most, skip)
}

func (s *Store) DeleteReport(ctx context.Context, actor string, id int64) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		r, err := db.One[Report](ctx, tx, "delete from feedback_reports where id = $1 returning id, team_id, channel_id, thread_ts, source_ts, user_id, text, created_at", id)
		if errors.Is(err, db.ErrNotFound) {
			return unknown("report")
		}
		if err != nil {
			return err
		}
		return Record(ctx, tx, actor, "feedback.delete", target(r.TeamID, r.ChannelID), map[string]any{"report": id})
	})
	return err
}
