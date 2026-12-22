package settings

import (
	"context"
	"errors"

	"lumi/internal/db"
	"lumi/internal/secretbox"
)

type Store struct {
	db  *db.DB
	box *secretbox.Box
}

func New(d *db.DB, box *secretbox.Box) *Store { return &Store{db: d, box: box} }

type Workspace struct {
	TeamID    string `db:"team_id"`
	Name      string `db:"name"`
	BotUserID string `db:"bot_user_id"`
	BotID     string `db:"bot_id"`
}

type Channel struct {
	TeamID       string `db:"team_id"`
	ChannelID    string `db:"channel_id"`
	Name         string `db:"name"`
	Enabled      bool   `db:"enabled"`
	Model        string `db:"model"`
	Effort       string `db:"effort"`
	Instructions string `db:"instructions"`
	AutoReplies  bool   `db:"auto_replies"`
}

func (s *Store) Workspace(ctx context.Context, team string) (Workspace, error) {
	return db.One[Workspace](ctx, s.db, "select team_id, name, bot_user_id, bot_id from workspaces where team_id = $1", team)
}

func (s *Store) Pair(ctx context.Context, w Workspace, token string) error {
	_, err := s.db.Exec(ctx, `insert into workspaces (team_id, name, bot_user_id, bot_id, bot_token) values ($1, $2, $3, $4, $5)
		on conflict (team_id) do update set name = excluded.name, bot_user_id = excluded.bot_user_id, bot_id = excluded.bot_id, bot_token = excluded.bot_token`,
		w.TeamID, w.Name, w.BotUserID, w.BotID, s.box.Seal(token, w.TeamID))
	return err
}

func (s *Store) BotToken(ctx context.Context, team string) (string, error) {
	var sealed []byte
	if err := s.db.QueryRow(ctx, "select bot_token from workspaces where team_id = $1", team).Scan(&sealed); err != nil {
		return "", err
	}
	return s.box.Open(sealed, team)
}

func (s *Store) Channel(ctx context.Context, team, channel string) (Channel, error) {
	c, err := db.One[Channel](ctx, s.db, "select team_id, channel_id, name, enabled, model, effort, instructions, auto_replies from channels where team_id = $1 and channel_id = $2", team, channel)
	if errors.Is(err, db.ErrNotFound) {
		return Channel{TeamID: team, ChannelID: channel}, nil
	}
	return c, err
}

func (s *Store) SaveChannel(ctx context.Context, c Channel) error {
	_, err := s.db.Exec(ctx, `insert into channels (team_id, channel_id, name, enabled, model, effort, instructions, auto_replies) values ($1, $2, $3, $4, $5, $6, $7, $8)
		on conflict (team_id, channel_id) do update set name = excluded.name, enabled = excluded.enabled, model = excluded.model, effort = excluded.effort, instructions = excluded.instructions, auto_replies = excluded.auto_replies`,
		c.TeamID, c.ChannelID, c.Name, c.Enabled, c.Model, c.Effort, c.Instructions, c.AutoReplies)
	return err
}
