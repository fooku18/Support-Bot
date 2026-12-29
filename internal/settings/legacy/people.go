package legacy

import (
	"context"
	"encoding/hex"
	"fmt"
	"time"
)

func (m *mover) takeAccounts(ctx context.Context) error {
	n, admins := 0, 0
	err := m.each(ctx, "select name, password_hash, admin, disabled, created_at, last_login_at from admin_users order by id", func(scan scanner) error {
		var name, password string
		var admin, disabled bool
		var created int64
		var last *int64
		if err := scan(&name, &password, &admin, &disabled, &created, &last); err != nil {
			return err
		}
		var signedIn *time.Time
		if last != nil {
			at := moment(*last)
			signedIn = &at
		}
		n++
		if admin && !disabled {
			admins++
		}
		return m.put(ctx, "insert into accounts (name, password, admin, disabled, created_at, signed_in_at) values ($1, $2, $3, $4, $5, $6)", name, password, admin, disabled, moment(created), signedIn)
	})
	if n > 0 {
		m.comes("%s, passwords and single sign-on as before.", count(n, "account", "accounts"))
	}
	if admins == 0 {
		m.then("Create an administrator with `lumi admin <name>`: none came over.")
	}
	return err
}

func (m *mover) takeTokens(ctx context.Context) error {
	type token struct {
		name, by string
		hash     []byte
		created  int64
	}
	var tokens []token
	names := map[string]bool{}
	if err := m.each(ctx, "select name, hash, created_by, updated_at from api_tokens order by id", func(scan scanner) error {
		var t token
		var hash string
		if err := scan(&t.name, &hash, &t.by, &t.created); err != nil {
			return err
		}
		var err error
		if t.hash, err = hex.DecodeString(hash); err != nil {
			m.stays("The API token %q %s Create it again.", t.name, damaged)
			return nil
		}
		tokens = append(tokens, t)
		names[t.name] = true
		return nil
	}); err != nil {
		return err
	}
	if len(tokens) > 0 {
		m.comes("%s.", count(len(tokens), "API token", "API tokens"))
	}
	used := map[string]bool{}
	for _, t := range tokens {
		given := t.name
		for n := 2; used[t.name] || t.name != given && names[t.name]; n++ {
			t.name = fmt.Sprintf("%s-%d", given, n)
		}
		used[t.name] = true
		if t.name != given {
			m.comes("Another API token named %q, as %q, because names are unique here.", given, t.name)
		}
		if err := m.put(ctx, "insert into api_tokens (name, hash, created_by, created_at) values ($1, $2, $3, $4)", t.name, t.hash, t.by, moment(t.created)); err != nil {
			return err
		}
	}
	return nil
}

func (m *mover) takeFeedback(ctx context.Context) error {
	n := 0
	err := m.each(ctx, "select a.id, a.team_id, a.channel_id, coalesce(a.thread_ts, ''), a.user_id, a.body, a.created_at from feedback_reports a join installations i on i.team_id = a.team_id order by a.created_at, a.id", func(scan scanner) error {
		var id, team, channel, thread, user, text string
		var created int64
		if err := scan(&id, &team, &channel, &thread, &user, &text, &created); err != nil {
			return err
		}
		n++
		return m.put(ctx, "insert into feedback_reports (team_id, channel_id, thread_ts, source_ts, user_id, text, created_at) values ($1, $2, $3, $4, $5, $6, $7)", team, channel, thread, id, user, text, moment(created))
	})
	if n > 0 {
		m.comes("%s.", count(n, "feedback report", "feedback reports"))
	}
	return err
}
