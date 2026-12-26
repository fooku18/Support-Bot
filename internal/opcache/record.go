package opcache

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	mostWrites      = 3
	mostInWorkspace = 30
	mostInChannel   = 15
	notWritable     = "This request cannot record operational notes. Say what you found in your answer instead."
	full            = "Operational cache scope is full of human-stated notes."
	conflict        = "A person stated the existing note, so nothing was changed. If your live evidence contradicts it, report the conflict in this thread; do not try to overwrite it."
)

type outcome struct {
	Outcome  string  `json:"outcome"`
	Message  string  `json:"message,omitempty"`
	Note     *shown  `json:"note,omitempty"`
	Existing *shown  `json:"existing,omitempty"`
	Related  []shown `json:"related_notes,omitempty"`
}

func (c Cache) recorder(r run.Run) tool.Tool {
	return tool.New(tool.Spec{
		Name:        recordNote,
		Description: fmt.Sprintf("Record or update one short operational note, so that other threads find what is known about an incident or a degraded service. One note for each entity_key: the same key replaces its note. Record only what live tools established or a person explicitly stated in this thread, never what you only read in a note, and no secrets, customer data or names of people. In a public channel everybody in the workspace can get it unless channel_only is true. At most %d notes per request. It ends web lookups for the rest of the thread, so finish those first.", mostWrites),
		Always:      true,
		Input: schema.Object(
			schema.Need("entity_key", schema.String("What it is about, as type:name in lower case, e.g. service:checkout or provider:example-cdn. Read the notes first and use an existing key when it fits.")),
			schema.Need("status", schema.String("").OneOf(investigating, identified, mitigated, resolved)),
			schema.Need("summary", schema.String(fmt.Sprintf("One or two plain sentences with the finding and its evidence, at most %d characters.", longestSummary))),
			schema.May("ttl_hours", schema.Int(fmt.Sprintf("Hours until it expires, 1 to %d, default %d. A resolved note stays at most 6.", mostHours, usualHours)).Between(1, mostHours)),
			schema.May("channel_only", schema.Bool("true keeps the note in this channel. In a private channel it always stays there.")),
			schema.May("stated_by_person", schema.Bool("true only when a person explicitly stated exactly this in this thread, not when you concluded it.")),
		),
	}, func(ctx context.Context, call tool.Request, in input) (tool.Result, error) {
		may, err := c.rights(ctx, r)
		if err != nil {
			return tool.Result{}, err
		}
		if !may.write {
			return tool.Result{Text: notWritable, Error: true}, nil
		}
		entry, stays, err := in.entry(may, r.ChannelID)
		if err != nil {
			return refusal(err)
		}
		entry.SourceChannel, entry.SourceName, entry.SourceThread = r.ChannelID, may.channel, r.ThreadTS
		var out outcome
		err = c.DB.Tx(ctx, func(tx pgx.Tx) error {
			w := writing{tx: tx, run: r, call: call.Call}
			out, err = w.record(ctx, entry, stays, c.Now)
			return err
		})
		if err != nil {
			return refusal(err)
		}
		return tool.JSON(out)
	})
}

func refusal(err error) (tool.Result, error) {
	if why, ok := errors.AsType[refused](err); ok {
		return tool.Result{Text: string(why), Error: true}, nil
	}
	return tool.Result{}, err
}

type writing struct {
	tx   pgx.Tx
	run  run.Run
	call string
}

func (w writing) record(ctx context.Context, n note, stays time.Duration, clock func() time.Time) (outcome, error) {
	if err := w.lock(ctx); err != nil {
		return outcome{}, err
	}
	now := clock()
	all, err := active(ctx, w.tx, w.run.TeamID, w.run.ChannelID, true, now)
	if err != nil {
		return outcome{}, err
	}
	old := find(all, n.replaces)
	var repeated bool
	var writes int
	if err := w.tx.QueryRow(ctx, "select count(*), coalesce(bool_or(call_id = $2), false) from operational_note_calls where run_id = $1", w.run.ID, w.call).Scan(&writes, &repeated); err != nil {
		return outcome{}, err
	}
	if repeated {
		return outcome{Outcome: "duplicate_call", Note: old.shown(now)}, nil
	}
	if _, err := w.tx.Exec(ctx, "delete from operational_notes where team_id = $1 and expires_at <= $2", w.run.TeamID, now); err != nil {
		return outcome{}, err
	}
	if n.Kind == botTriage {
		stated := find(all, func(o note) bool { return o.Key == n.Key && o.Kind == humanStated && o.Channel != "" })
		stated = cmp.Or(stated, find(all, func(o note) bool { return o.Key == n.Key && o.Kind == humanStated }))
		if stated != nil {
			return outcome{Outcome: "kept_human_stated", Message: conflict, Existing: stated.shown(now)}, nil
		}
	}
	if old != nil && old.Status == n.Status && old.Summary == n.Summary && (old.Kind == n.Kind || n.Kind == botTriage) {
		return outcome{Outcome: "unchanged", Note: old.shown(now)}, nil
	}
	if writes >= mostWrites {
		return outcome{}, refused(fmt.Sprintf("This request has already recorded %d operational notes, which is the most. Say the rest in your answer.", mostWrites))
	}
	n.Created, n.Updated, n.Expires = now, now, now.Add(stays)
	done := "recorded"
	if old != nil {
		done, n.Created = "updated", old.Created
		if latest := old.Created.Add(triageStays); n.Kind == botTriage && n.Expires.After(latest) {
			n.Expires = latest
		}
	} else if all, err = w.makeRoom(ctx, all, n); err != nil {
		return outcome{}, err
	}
	if err := w.store(ctx, n); err != nil {
		return outcome{}, err
	}
	return outcome{Outcome: done, Note: n.shown(now), Related: show(related(n, all), now)}, nil
}

func find(all []note, is func(note) bool) *note {
	if i := slices.IndexFunc(all, is); i >= 0 {
		return &all[i]
	}
	return nil
}

func (n *note) shown(now time.Time) *shown {
	if n == nil {
		return nil
	}
	s := n.show(now)
	return &s
}

func (w writing) lock(ctx context.Context) error {
	for _, sql := range []string{
		"select pg_advisory_xact_lock(hashtext('opcache:' || $1::text))",
		"select 1 from workspaces where team_id = $1 for key share",
	} {
		if _, err := w.tx.Exec(ctx, sql, w.run.TeamID); err != nil {
			return err
		}
	}
	_, err := w.tx.Exec(ctx, "select 1 from channels where team_id = $1 and channel_id = $2 for key share", w.run.TeamID, w.run.ChannelID)
	return err
}

func (w writing) makeRoom(ctx context.Context, all []note, n note) ([]note, error) {
	most := mostInWorkspace
	if n.Channel != "" {
		most = mostInChannel
	}
	beside := slices.DeleteFunc(slices.Clone(all), func(o note) bool { return o.Channel != n.Channel })
	if len(beside) < most {
		return all, nil
	}
	if n.Kind == botTriage {
		beside = slices.DeleteFunc(beside, func(o note) bool { return o.Kind == humanStated })
	}
	if len(beside) == 0 {
		return nil, refused(full)
	}
	last := slices.MinFunc(beside, func(a, b note) int {
		return cmp.Or(cmp.Compare(a.worth(), b.worth()), a.Updated.Compare(b.Updated), cmp.Compare(a.Key, b.Key))
	})
	_, err := w.tx.Exec(ctx, "delete from operational_notes where team_id = $1 and channel_id is not distinct from nullif($2, '') and entity_key = $3", w.run.TeamID, last.Channel, last.Key)
	return slices.DeleteFunc(slices.Clone(all), last.replaces), err
}

func (n note) worth() (tier int) {
	if n.Kind == humanStated {
		tier += 2
	}
	if n.Status != resolved {
		tier++
	}
	return tier
}

func (w writing) store(ctx context.Context, n note) error {
	_, err := w.tx.Exec(ctx, `insert into operational_notes (team_id, channel_id, entity_key, status, summary, source_kind, source_channel_id, source_channel_name, source_thread_ts, source_run_id, created_at, updated_at, expires_at)
		values ($1, nullif($2, ''), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		on conflict (team_id, channel_id, entity_key) do update set
			status = excluded.status, summary = excluded.summary, source_kind = excluded.source_kind,
			source_channel_id = excluded.source_channel_id, source_channel_name = excluded.source_channel_name, source_thread_ts = excluded.source_thread_ts, source_run_id = excluded.source_run_id,
			superseded_count = operational_notes.superseded_count + 1, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
		w.run.TeamID, n.Channel, n.Key, n.Status, n.Summary, n.Kind, n.SourceChannel, n.SourceName, n.SourceThread, w.run.ID, n.Created, n.Updated, n.Expires)
	if err != nil {
		return err
	}
	_, err = w.tx.Exec(ctx, "insert into operational_note_calls (run_id, call_id, recorded_at) values ($1, $2, $3)", w.run.ID, w.call, n.Updated)
	return err
}
