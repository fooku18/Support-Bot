package accounts

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/scrypt"

	"lumi/internal/db"
	"lumi/internal/settings"
)

const (
	ShortestPassword = 12
	RefusalTakes     = 300 * time.Millisecond

	checksAtOnce  = 4
	mostFailures  = 5
	failuresCount = 15 * time.Minute
)

type Refused struct{ Text string }

func (r *Refused) Error() string { return r.Text }

var (
	ErrWrong    = &Refused{"Wrong name or password."}
	ErrLocked   = &Refused{"Too many failed sign-ins; try again in 15 minutes."}
	ErrBusy     = &Refused{"Too many sign-ins at once; try again in a moment."}
	ErrDisabled = &Refused{"Your account is disabled. Ask an admin to enable it."}
)

type cost struct{ n, r, p, length int }

func (c cost) hash(password string, salt []byte) (string, error) {
	key, err := scrypt.Key([]byte(password), salt, c.n, c.r, c.p, c.length)
	encoded := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("scrypt$%d$%d$%d$%s$%s", c.n, c.r, c.p, encoded(salt), encoded(key)), err
}

func hashPassword(password string) (string, error) {
	if utf8.RuneCountInString(password) < ShortestPassword {
		return "", invalid("Passwords need at least %d characters.", ShortestPassword)
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	return cost{16_384, 8, 1, 64}.hash(password, salt)
}

var nobodys = sync.OnceValues(func() (string, error) { return hashPassword(rand.Text()) })

func fits(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return false
	}
	number := func(i int) int { n, _ := strconv.Atoi(parts[i]); return n }
	salt, _ := base64.StdEncoding.DecodeString(parts[4])
	key, _ := base64.StdEncoding.DecodeString(parts[5])
	got, err := cost{number(1), number(2), number(3), len(key)}.hash(password, salt)
	return err == nil && len(key) > 0 && subtle.ConstantTimeCompare([]byte(got), []byte(stored)) == 1
}

func (s *Store) attempt(name string) (last bool, succeeded func(), err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for n, times := range s.failed {
		times = slices.DeleteFunc(times, func(t time.Time) bool { return now.Sub(t) >= failuresCount })
		if s.failed[n] = times; len(times) == 0 {
			delete(s.failed, n)
		}
	}
	if len(s.failed[name]) >= mostFailures {
		return false, nil, ErrLocked
	}
	s.failed[name] = append(s.failed[name], now)
	return len(s.failed[name]) == mostFailures, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if i := slices.Index(s.failed[name], now); i >= 0 {
			s.failed[name] = slices.Delete(s.failed[name], i, i+1)
		}
	}, nil
}

func (s *Store) check(ctx context.Context, name, password string) (string, error) {
	soonest := time.After(RefusalTakes)
	hash, err := s.compare(ctx, name, password)
	if errors.Is(err, ErrWrong) {
		select {
		case <-soonest:
		case <-ctx.Done():
		}
	}
	return hash, err
}

func (s *Store) compare(ctx context.Context, name, password string) (hash string, err error) {
	select {
	case s.checks <- struct{}{}:
		defer func() { <-s.checks }()
	default:
		return "", ErrBusy
	}
	last, succeeded, err := s.attempt(name[:min(len(name), 64)])
	if err != nil {
		return "", err
	}
	hash, err = nobodys()
	if err != nil {
		return "", err
	}
	a, err := db.One[struct {
		Password string
		Usable   bool
	}](ctx, s.db, "select password, password <> '' and not disabled as usable from accounts where name = $1", strings.ToValidUTF8(strings.ReplaceAll(name, "\x00", " "), " "))
	known := !errors.Is(err, db.ErrNotFound)
	if err != nil && known {
		return "", err
	}
	if a.Usable {
		hash = a.Password
	}
	if fits(password, hash) && a.Usable {
		succeeded()
		return hash, nil
	}
	if known {
		action := map[bool]string{true: "admin.login.locked", false: "admin.login.failed"}[last]
		if err := s.db.Tx(ctx, func(tx pgx.Tx) error { return settings.Record(ctx, tx, "anonymous", action, name, nil) }); err != nil {
			return "", err
		}
	}
	return "", ErrWrong
}

func (s *Store) ChangePassword(ctx context.Context, a Account, current, fresh string) error {
	wrong := invalid("The current password is wrong.")
	was, err := s.check(ctx, a.Name, current)
	if errors.Is(err, ErrWrong) {
		return wrong
	}
	if err != nil {
		return err
	}
	hash, err := hashPassword(fresh)
	if err != nil {
		return err
	}
	return s.db.Tx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "update accounts set password = $2 where id = $1 and password = $3 and not disabled", a.ID, hash, was)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return wrong
		}
		if _, err := tx.Exec(ctx, "delete from sessions where account_id = $1", a.ID); err != nil {
			return err
		}
		return settings.Record(ctx, tx, a.Actor(), "admin.password", a.Name, nil)
	})
}
