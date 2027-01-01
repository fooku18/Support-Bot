package follow

import (
	"context"
	"fmt"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/coding/publish"
	"lumi/internal/cron"
	compose "lumi/internal/request"
	"lumi/internal/run"
)

const (
	oneDay       = 24 * time.Hour
	workingWeek  = 5 * oneDay
	quietLongest = 10 * oneDay
	quietEnough  = 3 * oneDay
	opens        = 9
	closes       = 17
	draftWaits   = "It is still a draft: mark it as ready in GitLab when it is done."
	pressWaits   = "It is still a draft: press **Ready for review** in this thread when it is done."
	reviewWaits  = "It waits for a review or a merge."
	elseClose    = "Close it if it is no longer needed."
)

var aMonday = time.Date(2001, time.January, 1, 0, 0, 0, 0, time.UTC)

func workedUntil(t time.Time) time.Duration {
	year, month, day := t.Date()
	onTheClock := time.Date(year, month, day, t.Hour(), t.Minute(), t.Second(), 0, time.UTC)
	since := onTheClock.Sub(aMonday)
	weeks := since / (7 * oneDay)
	return weeks*workingWeek + min(since-weeks*7*oneDay, workingWeek)
}

func quietDays(updated string, now time.Time, zone *time.Location) (days int, due bool) {
	last, err := time.Parse(time.RFC3339, updated)
	if err != nil || last.After(now) {
		return 0, false
	}
	now = now.In(zone)
	if day := now.Weekday(); day == time.Saturday || day == time.Sunday || now.Hour() < opens || now.Hour() >= closes {
		return 0, false
	}
	quiet := workedUntil(now) - workedUntil(last.In(zone))
	return int(quiet / oneDay), quiet >= quietEnough && quiet <= quietLongest
}

func (f *Follower) remind(ctx context.Context, r *request, m *publish.MergeRequest, v verdict, judged string) error {
	if r.Reminded || r.Muted || m == nil || m.State != "opened" || r.place(m.SHA) < 0 || v.waits || v.key == "" || v.key != judged {
		return nil
	}
	zone, err := f.zone(ctx, r)
	if err != nil {
		return err
	}
	if _, due := quietDays(m.UpdatedAt, f.Now(), zone); !due {
		return nil
	}
	if same, err := f.unchanged(ctx, r, m); err != nil || !same {
		return err
	}
	if free, err := f.free(ctx, r); err != nil || !free {
		return err
	}
	days, due := quietDays(m.UpdatedAt, f.Now(), zone)
	if !due {
		return nil
	}
	if _, err := f.Guard.PostOnce(ctx, access.Post{Subject: r.subject(), After: r.Thread, Event: compose.NewsEvent, Forms: forms(r.reminder(m, v, days)),
		Key: fmt.Sprintf("merge-request-reminder:%s:%s", r.Conversation, r.ProjectID)}); err != nil {
		return err
	}
	f.Log.Info("reminded of a merge request", "conversation", r.Conversation, "project", r.Project, "merge_request", r.Number, "working_days", days)
	return f.keep(ctx, f.DB, r, "reminded_at = $3", f.Now())
}

func (f *Follower) zone(ctx context.Context, r *request) (*time.Location, error) {
	if access.IsBot(r.User) {
		return time.UTC, nil
	}
	slack, err := f.Guard.Slack(ctx, r.Team)
	if err != nil {
		return nil, err
	}
	zone, err := cron.Zone(f.People.Of(ctx, slack, r.Team, []string{r.User})[r.User].TZ)
	if err != nil {
		return time.UTC, nil
	}
	return zone, nil
}

func (f *Follower) unchanged(ctx context.Context, r *request, seen *publish.MergeRequest) (bool, error) {
	desk, err := f.GitLab.Desk(ctx, publish.Caller{Team: r.Team, Channel: r.Channel}, r.ProjectID)
	if err != nil {
		return false, err
	}
	now, err := desk.Read(ctx, r.Number)
	if err != nil || now == nil {
		return false, err
	}
	if now.State != "opened" || now.SHA != seen.SHA || now.UpdatedAt != seen.UpdatedAt {
		return false, nil
	}
	if err := r.onlyCounted(ctx, desk, now); err != nil {
		return false, err
	}
	a, b := now.Pipeline, seen.Pipeline
	return a == nil && b == nil || a != nil && b != nil && a.ID == b.ID && a.Status == b.Status, nil
}

func (f *Follower) free(ctx context.Context, r *request) (free bool, err error) {
	err = f.DB.QueryRow(ctx, `select exists (select 1 from publications p join followed f using (conversation_id, project_id) join conversations c on c.id = p.conversation_id
		where p.conversation_id = $1 and p.project_id = $2 and p.commit = $3 and p.run_id = $4 and not p.sending and f.reminded_at is null and f.ready_by = '' and not c.muted
		and not exists (select 1 from runs o where o.conversation_id = p.conversation_id and (o.state not in ('waiting', 'done') or o.kind = $5 and o.state = 'waiting')))`,
		r.Conversation, r.ProjectID, r.Commit, r.Run, run.Repair).Scan(&free)
	return free, err
}

func (r *request) reminder(m *publish.MergeRequest, v verdict, days int) string {
	missing := v.line
	switch {
	case v.ready && m.IsDraft() && r.Draft == publish.DraftBegun:
		missing = pressWaits
	case v.ready && m.IsDraft():
		missing = draftWaits
	case v.ready:
		missing = reviewWaits
	}
	text := fmt.Sprintf("The merge request %s has had no activity for %d working days. %s", r.name(), days, strings.TrimSpace(missing+" "+elseClose))
	if access.IsBot(r.User) {
		return text
	}
	return "<@" + r.User + "> " + text
}
