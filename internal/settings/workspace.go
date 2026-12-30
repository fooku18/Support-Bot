package settings

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/redact"
)

type Defaults struct {
	Instructions  string `db:"instructions" json:"instructions"`
	Model         string `db:"model" json:"model"`
	PlanningModel string `db:"planning_model" json:"planningModel"`
	CodingModel   string `db:"coding_model" json:"codingModel"`
	Effort        string `db:"effort" json:"effort"`
}

type Workspace struct {
	TeamID      string    `db:"team_id"`
	Name        string    `db:"name"`
	BotUserID   string    `db:"bot_user_id"`
	BotID       string    `db:"bot_id"`
	Scopes      string    `db:"scopes"`
	InstalledBy string    `db:"installed_by"`
	InstalledAt time.Time `db:"installed_at"`
	CrossPost   bool      `db:"cross_post"`
	Defaults
}

const (
	defaultColumns    = "instructions, model, planning_model, coding_model, effort"
	selectWorkspaces  = "select team_id, name, bot_user_id, bot_id, scopes, installed_by, installed_at, cross_post, " + defaultColumns + " from workspaces"
	LongestText       = 4000
	mostTrustedBots   = 100
	setDefaultsClause = "instructions = $1, model = $2, planning_model = $3, coding_model = $4, effort = $5"
)

func (w Workspace) Allows(scope string) bool {
	return w.Scopes == "" || slices.Contains(strings.Split(w.Scopes, ","), scope)
}

func (d Defaults) values() []any {
	return []any{d.Instructions, d.Model, d.PlanningModel, d.CodingModel, d.Effort}
}

func (s *Store) Workspaces(ctx context.Context) ([]Workspace, error) {
	return db.All[Workspace](ctx, s.db, selectWorkspaces+" order by team_id")
}

func (s *Store) Workspace(ctx context.Context, team string) (Workspace, error) {
	return db.One[Workspace](ctx, s.db, selectWorkspaces+" where team_id = $1", team)
}

func (s *Store) Pair(ctx context.Context, actor string, w Workspace, token string) error {
	redact.Hold(token)
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `insert into workspaces (team_id, name, bot_user_id, bot_id, bot_token, scopes, installed_by) values ($1, $2, $3, $4, $5, $6, $7)
			on conflict (team_id) do update set name = excluded.name, bot_user_id = excluded.bot_user_id, bot_id = excluded.bot_id, bot_token = excluded.bot_token,
			scopes = excluded.scopes, installed_by = excluded.installed_by, installed_at = now()`,
			w.TeamID, w.Name, w.BotUserID, w.BotID, s.box.Seal(token, w.TeamID), w.Scopes, actor); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, AddDirect, w.TeamID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "update connections set problem = '', warning = '', checked_at = null, version = version + 1 where team_id = $1 and credential is null", w.TeamID); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "workspace.pair", w.TeamID, map[string]any{"name": w.Name})
	})
	return err
}

type Bot struct {
	Token        string
	team, scopes string
	sealed       []byte
}

func (s *Store) Bot(ctx context.Context, team string) (Bot, error) {
	b := Bot{team: team}
	if err := s.db.QueryRow(ctx, "select bot_token, scopes from workspaces where team_id = $1", team).Scan(&b.sealed, &b.scopes); err != nil {
		return Bot{}, err
	}
	if len(b.sealed) == 0 {
		return Bot{}, db.ErrNotFound
	}
	var err error
	b.Token, err = s.box.Open(b.sealed, team)
	redact.Hold(b.Token)
	return b, err
}

func (s *Store) BotToken(ctx context.Context, team string) (string, error) {
	b, err := s.Bot(ctx, team)
	return b.Token, err
}

func (s *Store) Granted(ctx context.Context, b Bot, scopes string) error {
	all := strings.FieldsFunc(scopes, func(r rune) bool { return r == ',' || r == ' ' })
	slices.Sort(all)
	now := strings.Join(all, ",")
	if now == "" || now == b.scopes {
		return nil
	}
	_, err := s.db.Exec(ctx, "update workspaces set scopes = $1 where team_id = $2 and bot_token = $3 and scopes <> $1", now, b.team, b.sealed)
	return err
}

func (s *Store) RemoveWorkspace(ctx context.Context, actor, team string) error {
	_, err := s.change(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "delete from workspaces where team_id = $1", team)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return unknown("workspace")
		}
		return Record(ctx, tx, actor, "workspace.remove", team, nil)
	})
	return err
}

func (s *Store) SaveDefaults(ctx context.Context, actor, team string, edit func(*Defaults)) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		was, err := db.One[Defaults](ctx, tx, "select "+defaultColumns+" from workspaces where team_id = $1 for update", team)
		if errors.Is(err, db.ErrNotFound) {
			return unknown("workspace")
		}
		if err != nil {
			return err
		}
		now := was
		edit(&now)
		if err := s.check(was, &now); err != nil {
			return err
		}
		if now == was {
			return errUnchanged
		}
		if _, err := tx.Exec(ctx, "update workspaces set "+setDefaultsClause+" where team_id = $6", append(now.values(), team)...); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "workspace.settings", team, difference(was, now))
	})
}

var (
	control = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f-\x{9f}]`)
	Efforts = []string{"low", "medium", "high", "xhigh", "max"}
)

func tidy(text string) string {
	return strings.TrimSpace(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(text))
}

func (s *Store) check(was Defaults, now *Defaults) error {
	now.Instructions = tidy(now.Instructions)
	if n := utf8.RuneCountInString(now.Instructions); n > LongestText {
		return invalid("The instructions have %d characters; at most %d are possible.", n, LongestText)
	}
	if control.MatchString(now.Instructions) {
		return invalid("The instructions contain a control character.")
	}
	for _, m := range [][2]string{{was.Model, now.Model}, {was.PlanningModel, now.PlanningModel}, {was.CodingModel, now.CodingModel}} {
		if m[0] != m[1] && m[1] != "" && s.KnownModel != nil && !s.KnownModel(m[1]) {
			return invalid("There is no model %q in this deployment.", m[1])
		}
	}
	if now.Effort != "" && !slices.Contains(Efforts, now.Effort) {
		return invalid("The effort must be one of %s.", strings.Join(Efforts, ", "))
	}
	return nil
}

func (s *Store) SetCrossPost(ctx context.Context, actor, team string, on bool) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "update workspaces set cross_post = $2 where team_id = $1 and cross_post <> $2", team, on)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errUnchanged
		}
		return Record(ctx, tx, actor, "workspace.crossPost", team, map[string]any{"crossPost": on})
	})
}

type TrustedBot struct {
	BotID      string   `db:"bot_id" json:"botId"`
	Everywhere bool     `db:"everywhere" json:"everywhere"`
	Channels   []string `db:"channels" json:"channels"`
}

var (
	botID     = regexp.MustCompile(`^B[A-Z0-9]{2,20}$`)
	channelID = regexp.MustCompile(`^[CG][A-Z0-9]{2,20}$`)
)

func (s *Store) TrustedBots(ctx context.Context, team string) ([]TrustedBot, error) {
	return trustedBots(ctx, s.db, team)
}

func trustedBots(ctx context.Context, q db.Querier, team string) ([]TrustedBot, error) {
	return db.All[TrustedBot](ctx, q, "select bot_id, everywhere, channels from trusted_bots where team_id = $1 order by bot_id", team)
}

const trustsBot = "exists (select 1 from trusted_bots where team_id = $1 and bot_id = $3 and (everywhere or $2 = any(channels)))"

func (s *Store) Trusts(ctx context.Context, team, channel, bot string) (bool, error) {
	return trusts(ctx, s.db, team, channel, bot)
}

func trusts(ctx context.Context, q db.Querier, team, channel, bot string) (trusted bool, err error) {
	err = q.QueryRow(ctx, "select "+trustsBot, team, channel, bot).Scan(&trusted)
	return trusted, err
}

func (s *Store) BotAccess(ctx context.Context, team, channel, bot string) (trusted, enabled bool, err error) {
	err = s.db.QueryRow(ctx, "select "+trustsBot+", coalesce((select enabled from channels where team_id = $1 and channel_id = $2), false)", team, channel, bot).Scan(&trusted, &enabled)
	return trusted, enabled, err
}

func (s *Store) SaveTrustedBots(ctx context.Context, actor, team string, bots []TrustedBot) (bool, error) {
	return s.EditTrustedBots(ctx, actor, team, func([]TrustedBot) []TrustedBot { return bots })
}

func (s *Store) EditTrustedBots(ctx context.Context, actor, team string, edit func([]TrustedBot) []TrustedBot) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		return editTrustedBots(ctx, tx, actor, team, func(now []TrustedBot) ([]TrustedBot, error) { return edit(now), nil })
	})
}

func (s *Store) TrustBotInChannel(ctx context.Context, actor, team, channel, bot string) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		return editTrustedBots(ctx, tx, actor, team, func(now []TrustedBot) ([]TrustedBot, error) {
			var there bool
			err := tx.QueryRow(ctx, "select true from channels where team_id = $1 and channel_id = $2 for share", team, channel).Scan(&there)
			if errors.Is(err, db.ErrNotFound) {
				return nil, unknown("channel")
			}
			if err != nil {
				return nil, err
			}
			i := slices.IndexFunc(now, func(b TrustedBot) bool { return b.BotID == bot })
			if i < 0 {
				return append(now, TrustedBot{BotID: bot, Channels: []string{channel}}), nil
			}
			if !now[i].Everywhere {
				now[i].Channels = append(slices.Clone(now[i].Channels), channel)
			}
			return now, nil
		})
	})
}

func (s *Store) DistrustBotInChannel(ctx context.Context, actor, team, channel, bot string) (bool, error) {
	return s.EditTrustedBots(ctx, actor, team, func(now []TrustedBot) []TrustedBot {
		i := slices.IndexFunc(now, func(b TrustedBot) bool { return b.BotID == bot && !b.Everywhere })
		if i < 0 {
			return now
		}
		now[i].Channels = slices.DeleteFunc(slices.Clone(now[i].Channels), func(id string) bool { return id == channel })
		if len(now[i].Channels) == 0 {
			return slices.Delete(now, i, i+1)
		}
		return now
	})
}

func editTrustedBots(ctx context.Context, tx pgx.Tx, actor, team string, edit func([]TrustedBot) ([]TrustedBot, error)) error {
	var self string
	if err := tx.QueryRow(ctx, "select bot_id from workspaces where team_id = $1 for update", team).Scan(&self); errors.Is(err, db.ErrNotFound) {
		return unknown("workspace")
	} else if err != nil {
		return err
	}
	was, err := trustedBots(ctx, tx, team)
	if err != nil {
		return err
	}
	wanted, err := edit(slices.Clone(was))
	if err != nil {
		return err
	}
	now, err := cleanBots(wanted, self)
	if err != nil {
		return err
	}
	if slices.EqualFunc(was, now, func(a, b TrustedBot) bool {
		return a.BotID == b.BotID && a.Everywhere == b.Everywhere && slices.Equal(a.Channels, b.Channels)
	}) {
		return errUnchanged
	}
	if _, err := tx.Exec(ctx, "delete from trusted_bots where team_id = $1", team); err != nil {
		return err
	}
	for _, b := range now {
		if _, err := tx.Exec(ctx, "insert into trusted_bots (team_id, bot_id, everywhere, channels) values ($1, $2, $3, $4)", team, b.BotID, b.Everywhere, b.Channels); err != nil {
			return err
		}
	}
	if err := forgetTrusted(ctx, tx, team); err != nil {
		return err
	}
	return Record(ctx, tx, actor, "workspace.trustedBots", team, map[string]any{"from": was, "to": now})
}

func cleanBots(bots []TrustedBot, self string) ([]TrustedBot, error) {
	if len(bots) > mostTrustedBots {
		return nil, invalid("A workspace trusts at most %d bots.", mostTrustedBots)
	}
	seen := map[string]bool{}
	out := make([]TrustedBot, 0, len(bots))
	for _, given := range bots {
		b, err := given.Clean(self)
		if err != nil {
			return nil, err
		}
		if seen[b.BotID] {
			return nil, invalid("%s is listed twice.", b.BotID)
		}
		seen[b.BotID] = true
		out = append(out, b)
	}
	slices.SortFunc(out, func(a, b TrustedBot) int { return strings.Compare(a.BotID, b.BotID) })
	return out, nil
}

func (b TrustedBot) Clean(self string) (TrustedBot, error) {
	channels := slices.Clone(b.Channels)
	slices.Sort(channels)
	b.Channels = append([]string{}, slices.Compact(channels)...)
	switch {
	case !botID.MatchString(b.BotID):
		return b, invalid("%q is no bot ID; it looks like B0123456789.", b.BotID)
	case b.BotID == self:
		return b, invalid("The bot itself cannot be a trusted bot.")
	case b.Everywhere == (len(b.Channels) > 0):
		return b, invalid("%s needs either its channels or all channels.", b.BotID)
	}
	for _, c := range b.Channels {
		if !channelID.MatchString(c) {
			return b, invalid("%q is no channel ID; it looks like C0123456789.", c)
		}
	}
	return b, nil
}
