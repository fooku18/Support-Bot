package accounts

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/settings"
)

type Token struct {
	ID        int64     `db:"id"`
	Name      string    `db:"name"`
	CreatedBy string    `db:"created_by"`
	CreatedAt time.Time `db:"created_at"`
}

func (s *Store) Tokens(ctx context.Context) ([]Token, error) {
	return db.All[Token](ctx, s.db, "select id, name, created_by, created_at from api_tokens order by name")
}

func (s *Store) NewToken(ctx context.Context, actor, name string) (string, error) {
	if err := checkName(name); err != nil {
		return "", err
	}
	random, _ := secret()
	token := "lumi_" + random
	err := s.db.Tx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "insert into api_tokens (name, hash, created_by) values ($1, $2, $3) on conflict do nothing", name, digest(token), actor)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return conflict("A token with the name %s exists.", name)
		}
		return settings.Record(ctx, tx, actor, "token.create", name, nil)
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

func (s *Store) DeleteToken(ctx context.Context, actor string, id int64) error {
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		var name string
		err := tx.QueryRow(ctx, "delete from api_tokens where id = $1 returning name", id).Scan(&name)
		if errors.Is(err, db.ErrNotFound) {
			return fmt.Errorf("unknown token: %w", err)
		}
		if err != nil {
			return err
		}
		return settings.Record(ctx, tx, actor, "token.delete", name, nil)
	})
}

func (s *Store) TokenName(ctx context.Context, token string) (string, error) {
	var name string
	err := s.db.QueryRow(ctx, "select name from api_tokens where hash = $1", digest(token)).Scan(&name)
	return name, err
}
