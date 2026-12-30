package settings

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const (
	LongestSkill       = 8000
	longestDescription = 256
	mostSkills         = 16
)

type SkillDraft struct {
	Slug         string `db:"slug" json:"slug"`
	Description  string `db:"description" json:"description"`
	Instructions string `db:"instructions" json:"instructions"`
	Everywhere   bool   `db:"everywhere" json:"allChannels"`
	Enabled      bool   `db:"enabled" json:"enabled"`
}

type Skill struct {
	ID        string    `db:"id"`
	TeamID    string    `db:"team_id"`
	ChannelID string    `db:"channel_id"`
	Revision  int       `db:"revision"`
	UpdatedAt time.Time `db:"updated_at"`
	ChosenBy  []string  `db:"chosen_by"`
	SkillDraft
}

func (k Skill) Selectable() bool { return k.ChannelID == "" && !k.Everywhere }

const (
	selectSkills = `select s.id, s.team_id, coalesce(s.channel_id, '') as channel_id, s.slug, s.description, s.instructions, s.everywhere, s.enabled, s.revision, s.updated_at,
		array(select u.channel_id from channel_skills u where u.team_id = s.team_id and u.skill_id = s.id order by u.channel_id) as chosen_by from skills s`
	counts = `s.team_id = c.team_id and s.enabled and (s.everywhere or s.channel_id = c.channel_id
		or exists (select 1 from channel_skills u where u.team_id = c.team_id and u.channel_id = c.channel_id and u.skill_id = s.id))`
	bySlug = ` order by s.slug collate "C"`
)

func ActiveSkills(ctx context.Context, q db.Querier, team, channel string) ([]Skill, error) {
	return db.All[Skill](ctx, q, selectSkills+" join channels c on "+counts+" where c.team_id = $1 and c.channel_id = $2"+bySlug, team, Profile(channel))
}

func skills(ctx context.Context, q db.Querier, team string) ([]Skill, error) {
	return db.All[Skill](ctx, q, selectSkills+" where s.team_id = $1"+bySlug, team)
}

func skill(ctx context.Context, q db.Querier, team, id string) (Skill, error) {
	k, err := db.One[Skill](ctx, q, selectSkills+" where s.team_id = $1 and s.id = $2", team, id)
	if errors.Is(err, db.ErrNotFound) {
		return k, unknown("skill")
	}
	return k, err
}

func (s *Store) Skills(ctx context.Context, team string) ([]Skill, error) {
	return skills(ctx, s.db, team)
}

func (s *Store) Skill(ctx context.Context, team, id string) (Skill, error) {
	return skill(ctx, s.db, team, id)
}

var slugForm = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`)

func (d *SkillDraft) check(channel string) error {
	d.Slug = strings.ToLower(strings.TrimSpace(d.Slug))
	d.Description = strings.Join(strings.Fields(d.Description), " ")
	d.Instructions = tidy(d.Instructions)
	described, written := utf8.RuneCountInString(d.Description), utf8.RuneCountInString(d.Instructions)
	switch {
	case !slugForm.MatchString(d.Slug):
		return invalid("A slug has 1 to 64 lowercase letters, digits or hyphens, and starts and ends with a letter or digit.")
	case described == 0:
		return invalid("The description is missing. It says when the assistant should load the skill.")
	case described > longestDescription:
		return invalid("The description has %d characters; at most %d are possible.", described, longestDescription)
	case written == 0:
		return invalid("The instructions are missing.")
	case written > LongestSkill:
		return invalid("The instructions have %d characters; at most %d are possible.", written, LongestSkill)
	case control.MatchString(d.Description + d.Instructions):
		return invalid("The description or the instructions contain a control character.")
	case channel != "" && d.Everywhere:
		return invalid("A skill of a channel counts only in this channel.")
	}
	return nil
}

func (s *Store) changeSkills(ctx context.Context, team string, do func(tx pgx.Tx) error) (bool, error) {
	return s.change(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "select 1 from workspaces where team_id = $1 for update", team)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return unknown("workspace")
		}
		before, err := crowded(ctx, tx, team)
		if err != nil {
			return err
		}
		if err := do(tx); err != nil {
			return err
		}
		after, err := crowded(ctx, tx, team)
		if err != nil {
			return err
		}
		for _, c := range after {
			if !slices.ContainsFunc(before, func(b crowd) bool { return b.ChannelID == c.ChannelID && b.Skills >= c.Skills }) {
				return conflict("%s would have %d skills; at most %d are possible. Turn one off or take one away first.", c.Place, c.Skills, mostSkills)
			}
		}
		return nil
	})
}

type crowd struct {
	ChannelID string `db:"channel_id"`
	Place     string `db:"place"`
	Skills    int    `db:"skills"`
}

func crowded(ctx context.Context, tx pgx.Tx, team string) ([]crowd, error) {
	return db.All[crowd](ctx, tx, `select c.channel_id, c.place, count(*) as skills
		from (select $1::text as team_id, '' as channel_id, 'Every channel' as place
			union all select team_id, channel_id, case when channel_id = '`+DirectID+`' then name else '#' || coalesce(nullif(name, ''), channel_id) end from channels where team_id = $1) c
		join skills s on `+counts+` group by c.channel_id, c.place having count(*) > $2 order by c.channel_id`, team, mostSkills)
}

func slugFree(ctx context.Context, tx pgx.Tx, team, id, slug string) error {
	var taken bool
	if err := tx.QueryRow(ctx, "select exists (select 1 from skills where team_id = $1 and slug = $2 and id <> $3)", team, slug, id).Scan(&taken); err != nil {
		return err
	}
	if taken {
		return conflict("This workspace already has a skill with the slug %q, in its library or in one of its channels.", slug)
	}
	return nil
}

func (s *Store) AddSkill(ctx context.Context, actor, team, channel string, d SkillDraft) (Skill, error) {
	random := make([]byte, 8)
	rand.Read(random)
	id := "sk-" + hex.EncodeToString(random)
	_, err := s.changeSkills(ctx, team, func(tx pgx.Tx) error {
		if err := d.check(channel); err != nil {
			return err
		}
		if channel == DirectID {
			return unknown("channel")
		}
		if channel != "" {
			if _, err := lockChoices(ctx, tx, team, channel); err != nil {
				return err
			}
		}
		if err := slugFree(ctx, tx, team, id, d.Slug); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "insert into skills (id, team_id, channel_id, slug, description, instructions, everywhere, enabled) values ($1, $2, nullif($3, ''), $4, $5, $6, $7, $8)",
			id, team, channel, d.Slug, d.Description, d.Instructions, d.Everywhere, d.Enabled); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "skill.create", target(team, id), recorded(channel, d))
	})
	if err != nil {
		return Skill{}, err
	}
	return s.Skill(ctx, team, id)
}

func recorded(channel string, d SkillDraft) map[string]any {
	detail := fields(d)
	if channel != "" {
		detail["channel"] = channel
	}
	return detail
}

func overtaken(k Skill, revision int) error {
	if k.Revision != revision {
		return conflict("This skill changed in the meantime. Look at it again first.")
	}
	return nil
}

func (s *Store) SaveSkill(ctx context.Context, actor, team, id string, revision int, edit func(*SkillDraft)) (bool, error) {
	return s.changeSkills(ctx, team, func(tx pgx.Tx) error {
		was, err := skill(ctx, tx, team, id)
		if err != nil {
			return err
		}
		now := was.SkillDraft
		edit(&now)
		if err := now.check(was.ChannelID); err != nil {
			return err
		}
		if now == was.SkillDraft {
			return errUnchanged
		}
		if err := overtaken(was, revision); err != nil {
			return err
		}
		if err := slugFree(ctx, tx, team, id, now.Slug); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "update skills set slug = $2, description = $3, instructions = $4, everywhere = $5, enabled = $6, revision = revision + 1, updated_at = now() where id = $1",
			id, now.Slug, now.Description, now.Instructions, now.Everywhere, now.Enabled)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return unknown("skill")
		}
		if now.Everywhere {
			if _, err := tx.Exec(ctx, "delete from channel_skills where team_id = $1 and skill_id = $2", team, id); err != nil {
				return err
			}
		}
		return Record(ctx, tx, actor, "skill.update", target(team, id), difference(was.SkillDraft, now))
	})
}

func (s *Store) DeleteSkill(ctx context.Context, actor, team, id string, revision int) error {
	_, err := s.changeSkills(ctx, team, func(tx pgx.Tx) error {
		was, err := skill(ctx, tx, team, id)
		if err != nil {
			return err
		}
		if err := overtaken(was, revision); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from skills where id = $1", id); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "skill.delete", target(team, id), recorded(was.ChannelID, was.SkillDraft))
	})
	return err
}

func Chosen(all []Skill, channel string) []string {
	out := []string{}
	for _, k := range all {
		if k.Selectable() && slices.Contains(k.ChosenBy, channel) {
			out = append(out, k.ID)
		}
	}
	return out
}

func ChoiceFingerprint(chosen []string) string { return fingerprint(chosen) }

func (s *Store) ChooseSkills(ctx context.Context, actor, team, channel string, edit func(chosen []string) ([]string, error)) (bool, error) {
	return s.changeSkills(ctx, team, func(tx pgx.Tx) error {
		if _, err := lockChoices(ctx, tx, team, channel); err != nil {
			return err
		}
		all, err := skills(ctx, tx, team)
		if err != nil {
			return err
		}
		was := Chosen(all, channel)
		now, err := edit(slices.Clone(was))
		if err != nil {
			return err
		}
		for _, id := range now {
			if err := selectable(all, was, id); err != nil {
				return err
			}
		}
		before, after := slugs(all, was), slugs(all, now)
		if slices.Equal(before, after) {
			return errUnchanged
		}
		if _, err := tx.Exec(ctx, "delete from channel_skills where team_id = $1 and channel_id = $2 and skill_id <> all($3)", team, channel, append([]string{}, now...)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "insert into channel_skills (team_id, channel_id, skill_id) select $1, $2, unnest($3::text[]) on conflict do nothing", team, channel, now); err != nil {
			return err
		}
		return Record(ctx, tx, actor, "skill.assign", target(team, channel), map[string]any{"from": before, "to": after})
	})
}

func selectable(all []Skill, was []string, id string) error {
	i := slices.IndexFunc(all, func(k Skill) bool { return k.ID == id })
	switch {
	case i < 0:
		return invalid("This workspace has no skill %q. It may have been deleted meanwhile.", id)
	case all[i].ChannelID != "":
		return invalid("The skill %q belongs to a channel, so no channel can choose it.", all[i].Slug)
	case all[i].Everywhere:
		return invalid("The skill %q counts in all channels already.", all[i].Slug)
	case !all[i].Enabled && !slices.Contains(was, id):
		return conflict("Turn the skill %q on before a channel chooses it.", all[i].Slug)
	}
	return nil
}

func slugs(all []Skill, ids []string) []string {
	out := []string{}
	for _, k := range all {
		if slices.Contains(ids, k.ID) {
			out = append(out, k.Slug)
		}
	}
	return out
}
