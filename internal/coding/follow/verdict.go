package follow

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"lumi/internal/coding/publish"
	"lumi/internal/gitlabapi"
	"lumi/internal/settings"
)

const (
	noPipeline   = 30 * time.Minute
	noneExpected = 2 * time.Minute
	noResult     = 24 * time.Hour
	skew         = time.Minute
	mostFailed   = 10
	mostRepairs  = 3
	inScript     = "script_failure"
	person       = "A person must act: "
	onHold       = "A question is open in this thread; I go on when it is answered."
)

var deploys = regexp.MustCompile(`(?i)(^|[^a-z])(deploy|deployment|release|publish)([^a-z]|$)`)

type verdict struct {
	key    string
	line   string
	report string
	repair *repair
	ready  bool
	waits  bool
	ended  string
}

func (v verdict) told(text string) verdict {
	v.line, v.report = text, text
	return v
}

func (f *Follower) judge(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest) (verdict, error) {
	if v := f.over(ctx, d, r, m); v.ended != stillOpen {
		return v, nil
	}
	if m.SHA == "" {
		return verdict{}, errors.New("GitLab gave the merge request without its commit")
	}
	head, published := r.place(m.SHA), r.place(r.Commit)
	if head < 0 {
		return verdict{key: "pushed:" + m.SHA, line: fmt.Sprintf("Somebody else pushed to %s: %s. I repair nothing until this thread publishes again.", code(r.Branch), short(m.SHA))}, nil
	}
	age, p := f.Now().Sub(r.PushedAt), m.Pipeline
	if head < published || p == nil {
		return f.missed(ctx, d, r, m, age)
	}
	key, where := fmt.Sprintf("%s:%d:%s", m.SHA, p.ID, p.Status), pipeline(p)
	stopped := map[string]string{"canceled": "was canceled", "canceling": "was canceled", "skipped": "was skipped"}[p.Status]
	switch {
	case p.Status == "success":
		return verdict{key: key, ready: true, line: fmt.Sprintf("CI passed: %s succeeded on %s%s.", where, short(m.SHA), after(r.Repairs))}, nil
	case p.Status == "failed":
		return f.failure(ctx, d, r, m, key)
	case p.Status == "manual":
		return verdict{key: key}.told(fmt.Sprintf("The %s of %s waits for a manual job. %sstart the job or decide how to go on.%s", where, r.name(), person, stays(m))), nil
	case stopped != "":
		return verdict{key: key}.told(fmt.Sprintf("The %s of %s %s. %srun it again or decide how to go on.%s", where, r.name(), stopped, person, stays(m))), nil
	case age > noResult:
		return verdict{key: m.SHA + ":late"}.told(fmt.Sprintf("The %s of %s has no result 24 hours after the last publication. %scheck it.%s", where, r.name(), person, stays(m))), nil
	}
	return verdict{waits: true}, nil
}

func (f *Follower) over(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest) verdict {
	state := gone
	if m != nil {
		state = m.State
	}
	if state != merged && state != closed && state != gone {
		return verdict{}
	}
	v := verdict{key: state, ended: state, report: fmt.Sprintf("The merge request %s was %s.", r.name(), state)}
	if len(r.Comments) > 0 {
		v.report += " Its new comments no longer come here."
	}
	if state == closed && m.ClosedBy != nil {
		if self, err := d.Self(ctx); err == nil && m.ClosedBy.ID == self.ID {
			v.report = ""
		}
	}
	return v
}

func (r *request) counts(ctx context.Context, d *publish.Desk, m *publish.MergeRequest) (bool, error) {
	p := m.Pipeline
	if p == nil || p.SHA == "" {
		return false, nil
	}
	if p.SHA == m.SHA {
		return true, nil
	}
	made, err := time.Parse(time.RFC3339, p.CreatedAt)
	of := fmt.Sprintf("refs/merge-requests/%d/", r.Number)
	switch {
	case err != nil, p.Ref != of+"merge" && p.Ref != of+"train", made.Before(r.PushedAt.Add(-skew)):
		return false, nil
	case r.place(r.Commit) == 0, made.After(r.PushedAt.Add(skew)):
		return true, nil
	}
	merged, err := d.Commit(ctx, p.SHA)
	if publish.Missing(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !slices.ContainsFunc(merged.ParentIDs, func(id string) bool { return id != m.SHA && r.place(id) >= 0 }), nil
}

func (f *Follower) missed(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest, age time.Duration) (verdict, error) {
	if age < noneExpected {
		return verdict{waits: true}, nil
	}
	newest, err := d.Newest(ctx, nil)
	switch {
	case err != nil:
		return verdict{}, err
	case newest == nil:
		return verdict{key: r.Commit + ":none", ready: true}, nil
	case age < noPipeline:
		return verdict{waits: true}, nil
	}
	return verdict{key: r.Commit + ":missing"}.told(fmt.Sprintf("No pipeline started for %s of %s within 30 minutes. %scheck the CI configuration of the project or start a pipeline.%s", short(r.Commit), r.name(), person, stays(m))), nil
}

func (f *Follower) afterRepair(ctx context.Context, r *request, key, where string) (verdict, error) {
	v := verdict{key: key, line: r.Line}
	if r.Repair == "" {
		return v, nil
	}
	var ended bool
	if err := f.DB.QueryRow(ctx, "select state = 'done' from runs where id = $1", r.Repair).Scan(&ended); err != nil {
		return v, err
	}
	if !ended {
		return verdict{line: fmt.Sprintf("The %s failed. %s", where, onHold)}, nil
	}
	v.line = fmt.Sprintf("The %s failed, and the repair published no change. %sfix the failure, or mention me with how to go on.", where, person)
	return v, nil
}

func (f *Follower) failure(ctx context.Context, d *publish.Desk, r *request, m *publish.MergeRequest, key string) (verdict, error) {
	jobs, err := d.FailedJobs(ctx, m.Pipeline.ID)
	if err != nil {
		return verdict{}, err
	}
	newest := int64(0)
	for _, job := range jobs {
		newest = max(newest, job.ID)
	}
	if key = fmt.Sprintf("%s:%d", key, newest); r.Judged == key {
		return f.afterRepair(ctx, r, key, pipeline(m.Pipeline))
	}
	failed, where, v := fmt.Sprintf("The %s of %s failed", pipeline(m.Pipeline), r.name()), stays(m), verdict{key: key}
	switch {
	case len(jobs) == 0:
		return v.told(failed + " outside its jobs (a downstream pipeline or a configuration error), which a change here cannot repair. " + person + "fix the failure." + where), nil
	case len(jobs) > mostFailed:
		return v.told(fmt.Sprintf("%s in more than %d jobs, too many for a repair. %sfix the failures.%s", failed, mostFailed, person, where)), nil
	}
	for i, job := range jobs {
		if deploys.MatchString(job.Name) || deploys.MatchString(job.Stage) {
			return v.told(fmt.Sprintf("%s in the job %s, which deploys or releases. I cannot run that. %scheck the job.%s", failed, code(job.Name), person, where)), nil
		}
		if job.FailureReason == "" {
			if job, err = d.Job(ctx, job.ID); err != nil {
				return v, err
			}
			jobs[i].FailureReason = job.FailureReason
		}
		if job.FailureReason != inScript {
			return v.told(fmt.Sprintf("%s in the job %s (%s). Its script did not fail, so a change cannot repair it. %sretry the job in GitLab, and check its log if it fails again.%s", failed, code(job.Name), code(cmp.Or(job.FailureReason, "no reason given")), person, where)), nil
		}
	}
	before, err := f.failsOnTarget(ctx, d, r, jobs)
	if err != nil {
		return v, err
	}
	now, err := f.stands(ctx, r, m)
	switch {
	case err != nil:
		return v, err
	case now.asks:
		return verdict{line: failed + ". " + onHold}, nil
	case now.unsaved:
		return verdict{waits: true}, nil
	case now.unfit == "":
		v.repair = &repair{failed: failed, jobs: jobs, before: before}
		return v, nil
	}
	return v.told(fmt.Sprintf("%s in %s, and %s.%s %sfix the failure, or mention me with how to go on.%s", failed, names(jobs), now.unfit, alsoThere(r.Target, before), person, where)), nil
}

func (f *Follower) failsOnTarget(ctx context.Context, d *publish.Desk, r *request, jobs []gitlabapi.Job) (map[int64]gitlabapi.Job, error) {
	p, err := d.Newest(ctx, url.Values{"ref": {r.Target}, "scope": {"finished"}})
	if err != nil || p == nil || p.Status != "failed" {
		return nil, err
	}
	there, err := d.FailedJobs(ctx, p.ID)
	out := map[int64]gitlabapi.Job{}
	for _, job := range jobs {
		if i := slices.IndexFunc(there, func(t gitlabapi.Job) bool { return t.Name == job.Name && t.Stage == job.Stage }); i >= 0 {
			out[job.ID] = there[i]
		}
	}
	return out, err
}

type footing struct {
	asks    bool
	unsaved bool
	unfit   string
}

func (f *Follower) stands(ctx context.Context, r *request, m *publish.MergeRequest) (now footing, err error) {
	var planned, stopped, unpublished, before bool
	err = f.DB.QueryRow(ctx, `select exists (select 1 from runs where conversation_id = $1 and state = 'waiting'),
		exists (select 1 from sandboxes where conversation_id = $1 and name <> '' and used_at > saved_at),
		exists (select 1 from plans_in_force p join planned_projects w on w.plan_id = p.id where p.conversation_id = $1 and w.project_id = $2 and w.published),
		exists (select 1 from runs where conversation_id = $1 and retry),
		exists (select 1 from checkouts where conversation_id = $1 and project_id = $2 and tree <> $3),
		exists (select 1 from runs where event_key = $4)`, r.Conversation, r.ProjectID, r.Tree, r.repairKey(m.Pipeline.ID)).
		Scan(&now.asks, &now.unsaved, &planned, &stopped, &unpublished, &before)
	if err != nil {
		return now, err
	}
	err = settings.WithinBudget(ctx, f.DB, r.Team, r.Channel)
	used, over := errors.AsType[*settings.UsedUp](err)
	if err != nil && !over {
		return now, err
	}
	switch {
	case r.Halted:
		now.unfit = "`stop` ended the repairs of this thread"
	case before:
		now.unfit = "this pipeline had its repair already"
	case r.Repairs >= mostRepairs:
		now.unfit = fmt.Sprintf("%d repairs in a row are the limit", mostRepairs)
	case f.Now().Sub(r.PushedAt) > noResult:
		now.unfit = "the last publication is more than a day ago"
	case !planned:
		now.unfit = "the plan of this thread is no longer in force"
	case m.TargetBranch != r.Target:
		now.unfit = fmt.Sprintf("it merges into %s now, not into %s as the plan says", code(m.TargetBranch), code(r.Target))
	case stopped:
		now.unfit = "a request in this thread stopped before it was done"
	case unpublished:
		now.unfit = "the isolated workspace of this thread holds changes that are not published"
	case over:
		now.unfit = "the monthly budget of this " + used.Scope() + " is used up"
	}
	return now, nil
}

func names(jobs []gitlabapi.Job) string {
	var out []string
	for _, j := range jobs {
		out = append(out, code(j.Name))
	}
	if len(out) == 1 {
		return "the job " + out[0]
	}
	return "the jobs " + strings.Join(out, ", ")
}

func alsoThere(target string, before map[int64]gitlabapi.Job) string {
	if len(before) == 0 {
		return ""
	}
	var out []string
	for _, j := range before {
		out = append(out, code(j.Name))
	}
	slices.Sort(out)
	return fmt.Sprintf(" On %s fails too: %s.", code(target), strings.Join(out, ", "))
}

func after(repairs int) string {
	switch repairs {
	case 0:
		return ""
	case 1:
		return " after 1 repair"
	}
	return fmt.Sprintf(" after %d repairs", repairs)
}

func stays(m *publish.MergeRequest) string {
	if m.IsDraft() {
		return " The merge request stays a draft."
	}
	return ""
}
