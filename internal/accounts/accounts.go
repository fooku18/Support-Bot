package accounts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/settings"
)

type Store struct {
	db     *db.DB
	now    func() time.Time
	checks chan struct{}
	mu     sync.Mutex
	failed map[string][]time.Time
}

func New(d *db.DB, now func() time.Time) *Store {
	return &Store{db: d, now: now, checks: make(chan struct{}, checksAtOnce), failed: map[string][]time.Time{}}
}

type Account struct {
	ID         int64      `db:"id"`
	Name       string     `db:"name"`
	Single     bool       `db:"single"`
	Admin      bool       `db:"admin"`
	Disabled   bool       `db:"disabled"`
	SignedInAt *time.Time `db:"signed_in_at"`
}

const columns = "a.id, a.name, a.password = '' as single, a.admin, a.disabled, a.signed_in_at"

func (a Account) Actor() string {
	if a.Single {
		return "sso:" + a.Name
	}
	return a.Name
}

var allowed = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func invalid(format string, args ...any) error {
	return &settings.Invalid{Text: fmt.Sprintf(format, args...)}
}

func conflict(format string, args ...any) error {
	return &settings.Conflict{Text: fmt.Sprintf(format, args...)}
}

func checkName(given string) error {
	if !allowed.MatchString(given) {
		return invalid("A name has 1 to 64 letters, digits, dots, hyphens or underscores and starts with a letter or digit.")
	}
	return nil
}

func secret() (string, []byte) {
	text := rand.Text() + rand.Text()
	return text, digest(text)
}

func digest(text string) []byte {
	sum := sha256.Sum256([]byte(text))
	return sum[:]
}

func (s *Store) All(ctx context.Context) ([]Account, error) {
	return db.All[Account](ctx, s.db, "select "+columns+" from accounts a order by a.name")
}

func (s *Store) Add(ctx context.Context, actor, name, password string, admin bool) error {
	if err := checkName(name); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "insert into accounts (name, password, admin) values ($1, $2, $3) on conflict do nothing", name, hash, admin)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return conflict("An account with the name %s exists.", name)
		}
		return settings.Record(ctx, tx, actor, "admin.create", name, map[string]any{"admin": admin})
	})
}

func (s *Store) Rescue(ctx context.Context, actor, name string) (string, error) {
	if err := checkName(name); err != nil {
		return "", err
	}
	password := rand.Text()
	hash, err := hashPassword(password)
	if err != nil {
		return "", err
	}
	err = s.db.Tx(ctx, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `insert into accounts (name, password, admin) values ($1, $2, true)
			on conflict (name) do update set password = excluded.password, admin = true, disabled = false returning id`, name, hash).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from sessions where account_id = $1", id); err != nil {
			return err
		}
		return settings.Record(ctx, tx, actor, "admin.password", name, map[string]any{"admin": true})
	})
	if err != nil {
		return "", err
	}
	return password, nil
}

func (s *Store) SetAdmin(ctx context.Context, by Account, id int64, admin bool) error {
	action := map[bool]string{true: "admin.grant", false: "admin.revoke"}[admin]
	_, err := s.change(ctx, by, id, action, "You cannot change your own role.", "admin = $2 where id = $1", admin, false)
	return err
}

func (s *Store) SetDisabled(ctx context.Context, by Account, id int64, disabled bool) error {
	action := map[bool]string{true: "admin.disable", false: "admin.enable"}[disabled]
	_, err := s.change(ctx, by, id, action, "You cannot disable yourself.", "disabled = $2 where id = $1", disabled, disabled)
	return err
}

func (s *Store) SetPassword(ctx context.Context, by Account, id int64, password string) error {
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	name, err := s.change(ctx, by, id, "admin.password", "Change your own password under your name.", "password = $2 where id = $1 and password <> ''", hash, true)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.failed, name)
	return nil
}

func (s *Store) change(ctx context.Context, by Account, id int64, action, own, set string, value any, endSessions bool) (name string, err error) {
	if id == by.ID {
		return "", invalid("%s", own)
	}
	err = s.db.Tx(ctx, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, "update accounts set "+set+" returning name", id, value).Scan(&name)
		if errors.Is(err, db.ErrNotFound) {
			return fmt.Errorf("unknown account: %w", err)
		}
		if err != nil {
			return err
		}
		if endSessions {
			if _, err := tx.Exec(ctx, "delete from sessions where account_id = $1", id); err != nil {
				return err
			}
		}
		return settings.Record(ctx, tx, by.Actor(), action, name, nil)
	})
	return name, err
}
