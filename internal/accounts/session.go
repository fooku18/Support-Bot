package accounts

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/settings"
)

const (
	SessionLasts = 12 * time.Hour
	LinkLasts    = 10 * time.Minute
)

type Session struct {
	Account
	Key    []byte `db:"key"`
	Notice string `db:"notice"`
}

func (s *Store) SignIn(ctx context.Context, name, password string) (string, error) {
	hash, err := s.check(ctx, name, password)
	if err != nil {
		return "", err
	}
	return s.begin(ctx, name, hash, "admin.login")
}

func (s *Store) SignInWithProvider(ctx context.Context, email string) (string, error) {
	if _, err := s.db.Exec(ctx, "insert into accounts (name) values ($1) on conflict do nothing", email); err != nil {
		return "", err
	}
	return s.begin(ctx, email, "", "admin.login.oidc")
}

func (s *Store) begin(ctx context.Context, name, hash, action string) (string, error) {
	token, key := secret()
	return token, s.db.Tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "delete from sessions where expires_at <= now()"); err != nil {
			return err
		}
		a, err := db.One[Account](ctx, tx, "update accounts a set signed_in_at = now() where name = $1 and password = $2 and not disabled returning "+columns, name, hash)
		if errors.Is(err, db.ErrNotFound) {
			return ErrDisabled
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "insert into sessions (id, account_id, expires_at) values ($1, $2, now() + $3)", key, a.ID, SessionLasts); err != nil {
			return err
		}
		return settings.Record(ctx, tx, a.Actor(), action, a.Name, nil)
	})
}

func (s *Store) Session(ctx context.Context, token string) (Session, error) {
	return db.One[Session](ctx, s.db, "select "+columns+", s.id as key, s.notice from sessions s join accounts a on a.id = s.account_id where s.id = $1 and s.expires_at > now() and not a.disabled", digest(token))
}

func (s *Store) Notify(ctx context.Context, in Session, notice string) error {
	_, err := s.db.Exec(ctx, "update sessions set notice = $2 where id = $1", in.Key, notice)
	return err
}

func (s *Store) SignOut(ctx context.Context, in Session, everywhere bool) error {
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		action := "admin.logout"
		if everywhere {
			action = "admin.logout.everywhere"
		}
		if _, err := tx.Exec(ctx, "delete from sessions where id = $1 or $2 and account_id = $3", in.Key, everywhere, in.ID); err != nil {
			return err
		}
		return settings.Record(ctx, tx, in.Actor(), action, in.Name, nil)
	})
}

func (s *Store) NewInstallLink(ctx context.Context) (string, error) {
	state, key := secret()
	if _, err := s.db.Exec(ctx, "delete from install_links where expires_at <= now()"); err != nil {
		return "", err
	}
	_, err := s.db.Exec(ctx, "insert into install_links (id, expires_at) values ($1, now() + $2)", key, LinkLasts)
	return state, err
}

func (s *Store) UseInstallLink(ctx context.Context, state string) (bool, error) {
	tag, err := s.db.Exec(ctx, "delete from install_links where id = $1 and expires_at > now()", digest(state))
	return tag.RowsAffected() == 1, err
}
