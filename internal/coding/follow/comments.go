package follow

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/publish"
	"lumi/internal/gitlabapi"
)

const (
	quiet       = 3 * time.Minute
	longestWait = 15 * time.Minute
	mostADay    = 10
	watchFor    = 7 * 24 * time.Hour
	mostShown   = 20
	mostSaid    = 280
	mostText    = 10_000
)

const (
	fresh    = ""
	edited   = " (edited)"
	reopened = " (reopened)"
)

type watch struct {
	From     time.Time         `json:"from"`
	Since    time.Time         `json:"since"`
	Count    int               `json:"count"`
	Updated  string            `json:"updated"`
	Notes    map[string]string `json:"notes"`
	Resolved []string          `json:"resolved"`
	Waiting  []arrival         `json:"waiting"`
	Day      string            `json:"day"`
	Today    int               `json:"today"`
}

type arrival struct {
	Note int64     `json:"note"`
	Kind string    `json:"kind"`
	At   time.Time `json:"at"`
}

func (w *watch) due(now time.Time) bool {
	if len(w.Waiting) == 0 || w.Day == day(now) && w.Today >= mostADay {
		return false
	}
	first, last := w.Waiting[0].At, w.Waiting[0].At
	for _, a := range w.Waiting {
		if a.At.Before(first) {
			first = a.At
		}
		if a.At.After(last) {
			last = a.At
		}
	}
	return now.Sub(last) >= quiet || now.Sub(first) >= longestWait
}

func day(at time.Time) string { return at.UTC().Format(time.DateOnly) }

func (f *Follower) comments(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest) error {
	if len(r.Comments) == 0 || r.Muted {
		return nil
	}
	var w watch
	if err := json.Unmarshal(r.Comments, &w); err != nil {
		return err
	}
	now, text := f.Now(), ""
	if w.Notes == nil || w.Count != m.UserNotesCount || w.Updated != m.UpdatedAt || w.due(now) {
		all, err := d.Discussions(ctx, r.Number)
		if err != nil {
			return err
		}
		self, err := d.Self(ctx)
		if err != nil {
			return err
		}
		w.observe(all, self, now)
		w.Count, w.Updated = m.UserNotesCount, m.UpdatedAt
		if w.due(now) {
			text = w.send(r, all, now)
		}
	}
	var next any
	if text == "" && len(w.Waiting) == 0 && now.Sub(w.Since) >= watchFor {
		text = fmt.Sprintf("New comments on the merge request %s no longer come here: there was none for 7 days. Mention me with `watch !%d` to go on.", r.name(), r.Number)
	} else {
		raw, err := json.Marshal(w)
		if err != nil || text == "" && string(raw) == string(r.Comments) {
			return err
		}
		next = raw
	}
	return f.tell(ctx, r, text, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "update followed set comments = $3 where conversation_id = $1 and project_id = $2 and comments::text = $4", r.Conversation, r.ProjectID, next, string(r.Comments))
		if err == nil && tag.RowsAffected() == 0 {
			err = errMeanwhile
		}
		return err
	})
}

func hash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return base64.RawStdEncoding.EncodeToString(sum[:9])
}

func skipped(n gitlabapi.Comment, self gitlabapi.User) bool {
	return n.System || n.Internal || n.Confidential || n.By().ID == self.ID || asksIn(n.Body, self.Username) >= 0
}

func (w *watch) observe(all []gitlabapi.Discussion, self gitlabapi.User, now time.Time) {
	first := w.Notes == nil
	known, settled, there := w.Notes, w.Resolved, map[int64]bool{}
	w.Notes, w.Resolved = map[string]string{}, nil
	for _, d := range all {
		resolved := d.Resolved()
		var last *gitlabapi.Comment
		for i, n := range d.Notes {
			if n.System {
				continue
			}
			id, body := strconv.FormatInt(n.ID, 10), hash(n.Body)
			before, seen := known[id]
			w.Notes[id] = body
			if skipped(n, self) {
				continue
			}
			last, there[n.ID] = &d.Notes[i], true
			made, err := time.Parse(time.RFC3339, n.CreatedAt)
			old := first && (err != nil || !made.After(w.From))
			switch {
			case resolved || old:
			case !seen:
				w.arrive(n.ID, fresh, now)
			case before != body:
				w.arrive(n.ID, edited, now)
			}
		}
		if resolved {
			w.Resolved = append(w.Resolved, d.ID)
		} else if last != nil && slices.Contains(settled, d.ID) {
			w.arrive(last.ID, reopened, now)
		}
	}
	w.Waiting = slices.DeleteFunc(w.Waiting, func(a arrival) bool { return !there[a.Note] })
}

func (w *watch) arrive(note int64, kind string, now time.Time) {
	if !slices.ContainsFunc(w.Waiting, func(a arrival) bool { return a.Note == note }) {
		w.Waiting = append(w.Waiting, arrival{note, kind, now})
	}
}

func (w *watch) send(r *request, all []gitlabapi.Discussion, now time.Time) string {
	kinds := map[int64]string{}
	for _, a := range w.Waiting {
		kinds[a.Note] = a.Kind
	}
	text, shown := fmt.Sprintf("New comments on the merge request %s:", r.name()), 0
	for _, d := range all {
		group := ""
		for _, n := range d.Notes {
			kind, waits := kinds[n.ID]
			if !waits || shown == mostShown || len(text)+len(group) > mostText {
				continue
			}
			if group == "" {
				where := "Comment"
				if path, line := n.Position.Place(); path != "" {
					where = cut(path, mostSaid)
					if line > 0 {
						where += fmt.Sprintf(":%d", line)
					}
				}
				group = "\n\n" + link(where, fmt.Sprintf("%s#note_%d", r.URL, n.ID))
			}
			group += fmt.Sprintf("\n- @%s%s: %s", plain(n.By().Username), kind, plain(cut(oneLine(n.Body), mostSaid)))
			shown++
		}
		text += group
	}
	if left := len(w.Waiting) - shown; left > 0 {
		text += fmt.Sprintf("\n\n… and %s on GitLab.", count(left, "more comment"))
	}
	if w.Day != day(now) {
		w.Day, w.Today = day(now), 0
	}
	w.Waiting, w.Since, w.Today = nil, now, w.Today+1
	return text
}
