package opcache

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"lumi/internal/db"
)

const (
	investigating = "investigating"
	identified    = "identified"
	mitigated     = "mitigated"
	resolved      = "resolved"

	humanStated = "human_stated"
	botTriage   = "bot_triage"
)

type note struct {
	Channel       string    `db:"channel_id"`
	Key           string    `db:"entity_key"`
	Status        string    `db:"status"`
	Summary       string    `db:"summary"`
	Kind          string    `db:"source_kind"`
	SourceChannel string    `db:"source_channel_id"`
	SourceName    string    `db:"source_channel_name"`
	SourceThread  string    `db:"source_thread_ts"`
	Created       time.Time `db:"created_at"`
	Updated       time.Time `db:"updated_at"`
	Expires       time.Time `db:"expires_at"`
}

const noteColumns = "coalesce(channel_id, '') as channel_id, entity_key, status, summary, source_kind, source_channel_id, source_channel_name, source_thread_ts, created_at, updated_at, expires_at"

func active(ctx context.Context, q db.Querier, team, channel string, everywhere bool, now time.Time) ([]note, error) {
	return db.All[note](ctx, q, "select "+noteColumns+` from operational_notes
		where team_id = $1 and (channel_id = $2 or $3 and channel_id is null) and expires_at > $4
		order by updated_at desc, entity_key, channel_id nulls last`, team, channel, everywhere, now)
}

func (n note) replaces(o note) bool { return n.Key == o.Key && n.Channel == o.Channel }

type shown struct {
	Key           string `json:"entity_key"`
	Scope         string `json:"scope"`
	Status        string `json:"status"`
	Summary       string `json:"summary"`
	Kind          string `json:"source_kind"`
	SourceChannel string `json:"source_channel_id"`
	SourceName    string `json:"source_channel_name"`
	SourceThread  string `json:"source_thread_ts,omitempty"`
	Age           int    `json:"age_minutes"`
	Expires       int    `json:"expires_in_minutes"`
}

func (n note) show(now time.Time) shown {
	scope := "workspace"
	if n.Channel != "" {
		scope = "channel"
	}
	left := n.Expires.Sub(now) + time.Minute - 1
	return shown{n.Key, scope, n.Status, n.Summary, n.Kind, n.SourceChannel, n.SourceName, n.SourceThread, int(now.Sub(n.Updated) / time.Minute), int(left / time.Minute)}
}

func show(notes []note, now time.Time) []shown {
	out := make([]shown, len(notes))
	for i, n := range notes {
		out[i] = n.show(now)
	}
	return out
}

const (
	mostRelated   = 5
	shortestToken = 3
)

func name(key string) string {
	if _, rest, typed := strings.Cut(key, ":"); typed {
		return rest
	}
	return key
}

func tokens(name string) []string {
	all := strings.FieldsFunc(name, func(r rune) bool { return strings.ContainsRune("._/-", r) })
	return slices.DeleteFunc(all, func(t string) bool { return len(t) < shortestToken })
}

func related(to note, all []note) []note {
	own := name(to.Key)
	parts := tokens(own)
	exact := func(n note) int {
		if name(n.Key) == own {
			return 0
		}
		return 1
	}
	out := slices.DeleteFunc(slices.Clone(all), func(n note) bool {
		shares := slices.ContainsFunc(tokens(name(n.Key)), func(t string) bool { return slices.Contains(parts, t) })
		return n.replaces(to) || exact(n) != 0 && !shares
	})
	slices.SortStableFunc(out, func(a, b note) int { return cmp.Compare(exact(a), exact(b)) })
	return out[:min(len(out), mostRelated)]
}
