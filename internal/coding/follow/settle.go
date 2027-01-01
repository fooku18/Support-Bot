package follow

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/publish"
	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	leftDraft = "It stays a draft, because `stop` ended my work on it."
	runsAgain = "The pipeline runs again; press **Ready for review** once it has passed."
)

var errMeanwhile = errors.New("the thread went on meanwhile")

func (f *Follower) alone(ctx context.Context, tx pgx.Tx, r *request) (*run.Thread, error) {
	t, err := run.Lock(ctx, tx, r.subject())
	if err != nil {
		return nil, err
	}
	var still bool
	err = tx.QueryRow(ctx, `select not `+busy+` and p.commit = $3 and coalesce(f.stopped_at >= p.pushed_at, false) = $4 and f.ready_by = $5 from publications p join followed f using (conversation_id, project_id)
		where p.conversation_id = $1 and p.project_id = $2`, r.Conversation, r.ProjectID, r.Commit, r.Halted, r.ReadyBy).Scan(&still)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (t == nil || !still) {
		return nil, errMeanwhile
	}
	return t, err
}

func (f *Follower) tell(ctx context.Context, r *request, text string, with func(tx pgx.Tx) error) error {
	sent := func() {}
	err := f.DB.Tx(ctx, func(tx pgx.Tx) error {
		_, err := f.alone(ctx, tx, r)
		if err == nil {
			err = with(tx)
		}
		if err == nil && text != "" {
			sent, err = f.Say(ctx, tx, r.subject(), text)
		}
		return err
	})
	if err == nil {
		sent()
	}
	return err
}

func (f *Follower) settle(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest, v *verdict) error {
	if !v.ready {
		if err := f.unready(ctx, d, r, m, v); err != nil {
			return err
		}
	}
	if v.repair != nil {
		return f.repair(ctx, d, r, m, v)
	}
	ending := v.ready && (r.Draft == publish.DraftEnding || r.Draft != "" && r.ReadyBy != "")
	if ending {
		if v.key == r.Judged {
			v.line = r.Line
		}
		if err := f.ready(ctx, d, r, m, v); err != nil {
			return err
		}
	}
	switch {
	case v.key == "":
		if r.Judged == "" && v.line == "" {
			v.line = r.Line
		}
		return nil
	case v.key == r.Judged && r.Repair == "" && !ending:
		v.line = r.Line
		return nil
	case r.Muted && v.report != "" && !ending:
		return nil
	}
	err := f.tell(ctx, r, r.unlessMuted(v.report), func(tx pgx.Tx) error {
		if ending {
			if err := f.notDraft(ctx, tx, r); err != nil {
				return err
			}
		}
		if v.ready {
			r.Repairs = 0
		}
		return f.keep(ctx, tx, r, "judged = $3, line = $4, repair = null, repairs = $5", v.key, v.line, r.Repairs)
	})
	if err == nil && ending {
		r.Draft, r.ReadyBy = "", ""
	}
	return err
}

func (r *request) unlessMuted(text string) string {
	if r.Muted {
		return ""
	}
	return text
}

func (f *Follower) unready(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest, v *verdict) error {
	judged, line, own := r.Judged, r.Line, verdict{}
	if passed(judged) {
		judged, line = "", ""
	}
	ending := r.Draft == publish.DraftEnding
	switch {
	case ending && v.ended == stillOpen:
		if err := f.ready(ctx, d, r, m, &own); err != nil {
			return err
		}
		line = own.line
	case ending:
	case r.ReadyBy == "" && judged == r.Judged:
		return nil
	case r.ReadyBy != "" && v.waits && (m.Pipeline == nil || m.Pipeline.Status != "failed"):
		line = runsAgain
	}
	err := f.tell(ctx, r, r.unlessMuted(own.report), func(tx pgx.Tx) error {
		if ending {
			if err := f.notDraft(ctx, tx, r); err != nil {
				return err
			}
		}
		return f.keep(ctx, tx, r, "judged = $3, line = $4, ready_by = ''", judged, line)
	})
	if err != nil {
		return err
	}
	r.Judged, r.Line, r.ReadyBy = judged, line, ""
	if ending {
		r.Draft = ""
	}
	return nil
}

func (f *Follower) notDraft(ctx context.Context, tx pgx.Tx, r *request) error {
	if err := f.drafted(ctx, tx, r, ""); err != nil {
		return err
	}
	return f.keep(ctx, tx, r, "ready_by = ''")
}

func (f *Follower) drafted(ctx context.Context, tx pgx.Tx, r *request, state string) error {
	_, err := tx.Exec(ctx, "update publications set draft = $3 where conversation_id = $1 and project_id = $2", r.Conversation, r.ProjectID, state)
	return err
}

func (f *Follower) ready(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest, v *verdict) error {
	if m.IsDraft() {
		err := f.markReady(ctx, d, r, m)
		if publish.Refused(err) && !publish.Limited(err) {
			text := fmt.Sprintf("The merge request %s is still a draft: %s. %smark it as ready in GitLab.", r.name(), plain(err.Error()), person)
			v.line, v.report = strings.TrimSpace(v.line+" "+text), text
			return nil
		}
		if err != nil {
			return err
		}
	}
	var asked, left []string
	for _, name := range d.Reviewers() {
		if m.Reviews(name) {
			asked = append(asked, "@"+name)
		} else {
			left = append(left, "@"+name)
		}
	}
	done, asks := "It is ready for review now", "; asked for one: "
	if r.ReadyBy != "" {
		done, asks = "Marked as ready by "+render.Person(r.ReadyBy), "; asked for a review: "
	}
	v.line = strings.TrimSpace(v.line + " " + done)
	if len(asked) > 0 {
		v.line += asks + code(strings.Join(asked, ", "))
	}
	v.line += "."
	if len(left) > 0 {
		v.report = fmt.Sprintf("The merge request %s is ready for review. GitLab did not ask %s for one (no such user, or no access to the project). %srequest that review.", r.name(), code(strings.Join(left, ", ")), person)
	}
	return nil
}

func (f *Follower) markReady(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest) error {
	if _, err := f.Guard.DuringRun(ctx, r.subject()); err != nil {
		return err
	}
	if err := f.tell(ctx, r, "", func(tx pgx.Tx) error { return f.drafted(ctx, tx, r, publish.DraftEnding) }); err != nil {
		return err
	}
	got, err := d.MarkReady(ctx, m)
	if err != nil {
		return err
	}
	m.MergeRequest = got
	if m.IsDraft() || m.State != "opened" {
		return fmt.Errorf("GitLab shows the merge request as %s and %q after it was marked as ready", m.State, cut(m.Title, 100))
	}
	f.Log.Info("merge request marked as ready", "conversation", r.Conversation, "project", r.Project, "merge_request", r.Number)
	return nil
}
