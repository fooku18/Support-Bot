package coding

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/depot"
	"lumi/internal/coding/plan"
	"lumi/internal/coding/publish"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/sandbox"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	mostPictures = 4
	keptInside   = "nothing was published: the plan keeps this change in the sandbox. If the requester wants to publish, call propose_plan again with deliverable merge_request"
	notInPlan    = "nothing was published: the plan in force changes nothing in %s. If the work needs a change there, call propose_plan with a new plan that names it"
	otherProject = "nothing was published: this run may publish only %s, whose merge request it was started for"
	followed     = "The bot follows the pipeline from here: it repairs what a change can repair and shows the merge request and its state below your answer. Do not wait for the pipeline."
	stillFails   = "nothing was published: these checks failed when they last ran:\n- %s\nFix the cause and run them again with verify. If one fails without your change too, or cannot pass here, publish with its command and the reason in failures; the merge request shows both"
	noMedia      = "nothing was published: %s cannot be attached (%w). Give names that screenshot returned in this thread, or paths of recordings in <checkout>/.acceptance/, each once"
	openedHere   = "this thread has no merge request; only the merge requests publish opened in this thread can be closed or reopened, any other one is for a person to change on GitLab"
)

type publishInput struct {
	Project     string `json:"project"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Media       []struct {
		Name    string `json:"name"`
		Caption string `json:"caption"`
	} `json:"media"`
	Deviations []explained `json:"planDeviations"`
	Failures   []failure   `json:"failures"`
	Secrets    []explained `json:"secrets"`
}

type explained struct {
	File   string `json:"file"`
	Reason string `json:"reason"`
}

type failure struct {
	Command string `json:"command"`
	Reason  string `json:"reason"`
}

func (s *Service) publishTools() []staged {
	text := func(about string, most float64) schema.Schema { return schema.String(about).Between(1, most) }
	turn := func(name, about string, t publish.Turn) staged {
		return staged{tool.New(tool.Spec{
			Name: name, Description: about, Changes: true, Always: true, Longest: longestOpen,
			Input: schema.Object(schema.May("project", schema.String("The project of the merge request (path, ID or checkout name); without it, every merge request of this thread."))),
		}, func(ctx context.Context, r tool.Request, in projectInput) (tool.Result, error) {
			text, err := s.turn(ctx, r, in.Project, t)
			return tool.Result{Text: text}, err
		}), func(now standing) bool { return now.published }}
	}
	return []staged{
		{inside(s, tool.Spec{
			Name:        "publish",
			Description: "Publish a repository's current state in this thread to the thread's branch and open its merge request, or update it on later calls. A check that failed when it last ran with verify holds it back until it passes, unless it failed before the change too or you say why in failures. It adds the merge request's verification section itself. Before that another reader reviews the change, which can take some minutes; the findings stand in the merge request as advice and come back to you.",
			Changes:     true,
			Input: schema.Object(
				schema.May("project", schema.String("The cloned project (path, ID or checkout name); optional with one checkout.")),
				schema.Need("title", text("The merge request title in the repository's own form (its AGENTS.md, CLAUDE.md or CONTRIBUTING and its recent merged titles); a ticket key only when the thread names one.", 240)),
				schema.Need("description", text(`What changed and why. No verification section: publish adds "How I verified" from the verify results.`, publish.MostWhat)),
				schema.May("media", schema.List("Screenshots and videos to show in the merge request description.", schema.Object(
					schema.Need("name", text("The name screenshot returned, or the path of a WebM or MP4 recording a script made: <checkout>/.acceptance/<file>.", 300)),
					schema.Need("caption", text("What it shows, for example Before or After.", 80)),
				)).Between(0, mostPictures)),
				schema.May("planDeviations", schema.List("A one-line reason for each changed file the plan doesn't list and each planned file left unchanged; shown in the merge request.", schema.Object(
					schema.Need("file", text("<checkout>/<path>", 300)),
					schema.Need("reason", text("", 200)),
				)).Between(0, 100)),
				schema.May("failures", schema.List("Only for checks that fail for another reason than your change; shown in the merge request.", schema.Object(
					schema.Need("command", text("The command as verify ran it.", 8000)),
					schema.Need("reason", text("Why it fails without your change, with the evidence.", 300)),
				)).Between(0, 20)),
				schema.May("secrets", schema.List("Only when publish names files with values that look like secrets: for each file, why the value is no real credential; shown in the merge request.", schema.Object(
					schema.Need("file", text("<checkout>/<path>", 300)),
					schema.Need("reason", text("", 200)),
				)).Between(0, 100)),
			),
		}, result(s.publish)), whenChanging},
		turn("close_merge_request", "Close this thread's own merge requests when someone in the thread asks for it: the one of project, or all of them. It never closes any other merge request, and a merged one stays as it is. publish refuses a closed merge request until it is reopened.", publish.Close),
		turn("reopen_merge_request", "Reopen merge requests of this thread that you closed, when someone in the thread asks for it: the one of project, or all of them. One a person closed stays closed for a person to reopen. After the reopen, publish updates it again.", publish.Reopen),
	}
}

func (s *Service) publish(ctx context.Context, r tool.Request, one *session, in publishInput) (string, error) {
	c, err := one.checkout(in.Project)
	if err != nil {
		return "", err
	}
	if err := s.bound(ctx, r.Run, c.ProjectID); err != nil {
		return "", err
	}
	text, err := s.publishOne(ctx, r, one, c, in)
	if err != nil {
		err = s.Publisher.Claim(context.WithoutCancel(ctx), r.Conversation, c.ProjectID, err)
	}
	return text, err
}

func (s *Service) publishOne(ctx context.Context, r tool.Request, one *session, c checkout, in publishInput) (string, error) {
	began := s.Now()
	row, err := s.inForce(ctx, r.Conversation)
	if err != nil {
		return "", err
	}
	if row == nil {
		return "", fmt.Errorf(notInPlan, c.Project)
	}
	p, _, err := row.read()
	if err != nil {
		return "", err
	}
	if p.Deliverable == plan.SandboxOnly {
		return "", errors.New(keptInside)
	}
	var planned bool
	if err := s.DB.QueryRow(ctx, "select exists (select 1 from planned_projects where plan_id = $1 and project_id = $2 and branch = $3 and published)", row.ID, c.ProjectID, c.Branch).Scan(&planned); err != nil {
		return "", err
	}
	if !planned {
		return "", fmt.Errorf(notInPlan, c.Project)
	}
	media, err := one.pictures(ctx, in)
	if err != nil {
		return "", err
	}
	work, left, err := one.snapshot(ctx, c)
	if err != nil {
		return "", err
	}
	defer work.Close()
	checks, err := one.evidence(ctx, r, c, work, p, in.Failures)
	if err != nil {
		return "", err
	}
	if held := named(checks, publish.Check.Holds); len(held) > 0 {
		return "", fmt.Errorf(stillFails, strings.Join(held, "\n- "))
	}
	beyond, err := one.beyond(ctx, r, c, work, p, in)
	if err != nil {
		return "", err
	}
	secrets, err := one.newSecrets(ctx, c, work, in.Secrets)
	if err != nil {
		return "", err
	}
	r.Left -= s.Now().Sub(began)
	reviewed, err := one.review(ctx, r, c, work, row, checks)
	if err != nil {
		return "", err
	}
	done, err := s.Publisher.Publish(ctx, publish.Order{
		Caller: caller(r), Conversation: r.Conversation, Permitted: r.Permitted, Plan: row.ID, ProjectID: c.ProjectID, Target: c.Branch, Work: work, Title: one.hide(in.Title),
		Report: publish.Report{What: one.hide(in.Description), Media: media, Checks: checks, Beyond: beyond, Secrets: secrets, Review: one.hide(reviewed.Section())},
	})
	if err == nil {
		err = s.followAgain(ctx, r.Conversation, c.ProjectID)
	}
	if err != nil {
		return "", err
	}
	missing, err := db.Strings(ctx, s.DB, `select checkout from planned_projects p where plan_id = $1 and published
		and not exists (select 1 from publications where conversation_id = $2 and project_id = p.project_id and iid <> 0) order by checkout`, row.ID, r.Conversation)

	if err != nil {
		return "", err
	}
	if len(missing) == 0 {
		s.pin(ctx, r.Run, row, published)
	}
	return told(done, c.Branch, left, checks, beyond, missing) + "\n\n" + reviewed.Told(), nil
}

func (one *session) pictures(ctx context.Context, in publishInput) (out []publish.Media, err error) {
	seen := map[string]bool{}
	for _, m := range in.Media {
		if seen[m.Name] {
			return nil, fmt.Errorf(noMedia, m.Name, errors.New("it is named twice"))
		}
		seen[m.Name] = true
		name := m.Name
		if strings.Contains(name, "/") {
			kept, err := sandbox.CallFor[sandbox.Media](ctx, one.client, "attach", sandbox.Path{Path: name}, 4*time.Minute)
			if err != nil {
				return nil, fmt.Errorf(noMedia, name, one.lost(err))
			}
			name = kept.Name
		}
		data, err := one.client.Media(ctx, name)
		if err != nil {
			return nil, fmt.Errorf(noMedia, name, one.lost(err))
		}
		if kind := http.DetectContentType(data); kind != "image/png" && kind != "video/mp4" {
			return nil, fmt.Errorf(noMedia, name, errors.New("it is neither a PNG picture nor an MP4 video"))
		}
		out = append(out, publish.Media{Name: name, Caption: one.hide(m.Caption), Data: data})
	}
	return out, nil
}

func (one *session) snapshot(ctx context.Context, c checkout) (*depot.Work, []string, error) {
	if err := one.lock(ctx); err != nil {
		return nil, nil, err
	}
	defer one.unlock()
	work, packed, bundle, err := one.take(ctx, c, "")
	if err == nil && work == nil {
		err = one.unchanged(ctx, c)
	}
	if err == nil {
		if err = one.keep(ctx, c, work, bundle); err != nil {
			work.Close()
		}
	}
	if err != nil {
		return nil, nil, fmt.Errorf("nothing was published: %w", err)
	}
	return work, packed.LeftOut, nil
}

func (one *session) unchanged(ctx context.Context, c checkout) error {
	all, err := one.Publisher.Of(ctx, one.row.Conversation)
	for _, k := range all {
		if k.ProjectID == c.ProjectID && k.Number != 0 {
			return fmt.Errorf("the files of %s are as they were cloned, but the merge request !%d still holds the change published before. If the requester wants it gone, call close_merge_request", c.Project, k.Number)
		}
	}
	return errors.Join(fmt.Errorf("the files of %s are as they were cloned", c.Project), err)
}

type ran struct {
	Dir     string `db:"dir"`
	Command string `db:"command"`
	Tree    string `db:"tree"`
	Passed  bool   `db:"passed"`
	Wrote   bool   `db:"wrote"`
}

func (one *session) evidence(ctx context.Context, r tool.Request, c checkout, work *depot.Work, p plan.Plan, failures []failure) ([]publish.Check, error) {
	base, err := work.BaseTree(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := db.All[ran](ctx, one.DB, "select dir, command, tree, passed, wrote from checks where conversation_id = $1 and checkout = $2 order by id", r.Conversation, c.Name)
	if err != nil {
		return nil, err
	}
	var order []string
	all, exact := map[string]publish.Check{}, map[string]bool{}
	at := func(dir, command string) (key string, one publish.Check) {
		key = dir + "\x00" + strings.TrimSpace(command)
		one, known := all[key]
		if !known {
			order = append(order, key)
			one = publish.Check{Command: command, Dir: strings.Trim(strings.TrimPrefix(dir, c.Name), "/")}
		}
		return key, one
	}
	for _, row := range rows {
		key, one := at(row.Dir, row.Command)
		ended := publish.Failed
		if row.Passed {
			ended = publish.Passed
		}
		if row.Tree == base {
			one.Before = ended
		}
		if these := row.Tree == work.Tree && !row.Wrote; these || !exact[key] {
			one.Last, one.Only, one.Edited, exact[key] = ended, row.Tree == base, !these, these
		}
		all[key] = one
	}
	ran := len(order)
	for _, planned := range p.Checks {
		dir := plan.Path(planned.Cwd)
		if plan.Checkout(dir) != c.Name || slices.ContainsFunc(order[:ran], func(key string) bool {
			at, command, _ := strings.Cut(key, "\x00")
			return at == dir && publish.Same(command, planned.Command)
		}) {
			continue
		}
		key, one := at(dir, planned.Command)
		all[key] = one
	}
	out := make([]publish.Check, len(order))
	for i, key := range order {
		out[i] = all[key]
	}
	for _, f := range failures {
		if !explain(out, f, publish.Same) {
			explain(out, f, publish.Shown)
		}
	}
	for i, check := range out {
		out[i].Command, out[i].Reason = one.hide(check.Command), one.hide(check.Reason)
	}
	return out, nil
}

func explain(checks []publish.Check, f failure, match func(command, name string) bool) (found bool) {
	for i, c := range checks {
		if match(c.Command, f.Command) {
			checks[i].Reason, found = f.Reason, true
		}
	}
	return found
}

func (one *session) beyond(ctx context.Context, r tool.Request, c checkout, work *depot.Work, p plan.Plan, in publishInput) (out []publish.Deviation, err error) {
	before, err := db.All[planRow](ctx, one.DB, "select "+planColumns+" from plans where conversation_id = $1 and confirmed_at is not null", r.Conversation)
	if err != nil {
		return nil, err
	}
	var earlier, changed []string
	for _, row := range before {
		old, _, err := row.read()
		if err != nil {
			return nil, err
		}
		earlier = append(earlier, old.Files()...)
	}
	for _, change := range work.Changes {
		changed = append(changed, change.Path)
	}
	reasons := map[string]string{}
	for _, d := range in.Deviations {
		reasons[plan.Path(d.File)] = d.Reason
	}
	for _, d := range p.Beyond(earlier, c.Name, changed) {
		out = append(out, publish.Deviation{File: strings.TrimPrefix(d.File, c.Name+"/"), Note: d.Note, Reason: one.hide(reasons[d.File])})
	}
	return out, nil
}

func named(checks []publish.Check, wanted func(publish.Check) bool) (out []string) {
	for _, c := range checks {
		if wanted(c) {
			out = append(out, c.Name()+": "+c.State())
		}
	}
	return out
}

func told(done publish.Published, target string, left []string, checks []publish.Check, beyond []publish.Deviation, missing []string) string {
	parts := []string{fmt.Sprintf("Published %s: commit %s on %s and merge request !%d (%s) into %s.", done.Project, done.Commit[:12], done.Branch, done.Number, done.URL, target)}
	add := func(items []string, format string) {
		if len(items) > 0 {
			parts = append(parts, fmt.Sprintf(format, strings.Join(items, ", ")))
		}
	}
	switch {
	case done.Draft && done.Begun:
		parts = append(parts, "It is a draft until a person in this thread presses Ready for review below your answer, once its pipeline has passed.")
	case done.Draft:
		parts = append(parts, "It is a draft, because a person made it one.")
	}
	parts = append(parts, followed)
	add(done.Conflicts, "It conflicts with what is on "+target+" by now, in %s. A person has to resolve that; say so in your answer.")
	add(left, "Not in the commit, because of their size or as a repository of their own: %s.")
	add(done.Left, "Not attached: %s.")
	add(named(checks, func(c publish.Check) bool { return c.Last != publish.Passed || c.Edited }), "Not verified on the published files: %s. Name it in the line Not tested of your answer.")
	var unexplained []string
	for _, d := range beyond {
		if d.Reason == "" {
			unexplained = append(unexplained, d.File)
		}
	}
	add(unexplained[:min(len(unexplained), 20)], `The merge request shows "no reason given" for %s: call publish again with planDeviations to add the reasons.`)
	add(missing, "The plan also changes files in %s, with no merge request in this thread yet: publish those too, or say in your answer which planned changes you left out and why.")
	return strings.Join(append(parts, "Later publish calls in this thread update the same merge request."), " ")
}

func (s *Service) turn(ctx context.Context, r tool.Request, project string, t publish.Turn) (string, error) {
	all, err := s.Publisher.Of(ctx, r.Conversation)
	if err != nil {
		return "", err
	}
	if len(all) == 0 {
		return "", errors.New(openedHere)
	}
	chosen := slices.DeleteFunc(slices.Clone(all), func(k publish.Kept) bool { return project != "" && !k.Named(project) })
	if len(chosen) == 0 {
		var known []string
		for _, k := range all {
			known = append(known, k.Project)
		}
		return "", fmt.Errorf("%s has no merge request in this thread; its merge requests are in %s. Any other merge request is for a person to change on GitLab", project, strings.Join(known, ", "))
	}
	var lines []string
	for _, k := range chosen {
		told, done := s.Publisher.Turn(ctx, caller(r), r.Permitted, k, t)
		lines = append(lines, told)
		if t == publish.Reopen {
			if done {
				if err := s.steerable(ctx, r.Run); err != nil {
					return "", err
				}
			}
			if err := s.followAgain(ctx, r.Conversation, k.ProjectID); err != nil {
				return "", err
			}
		}
	}
	return strings.Join(lines, "\n"), ctx.Err()
}

func (s *Service) steerable(ctx context.Context, by string) error {
	return s.DB.Tx(ctx, func(tx pgx.Tx) error { return run.MakeSteerable(ctx, tx, by) })
}

func (s *Service) followAgain(ctx context.Context, conversation, project string) error {
	_, err := s.DB.Exec(ctx, "update followed set ended = '', reopened = reopened + 1 where conversation_id = $1 and project_id = $2", conversation, project)
	return err
}

func (s *Service) Aside(ctx context.Context, r run.Run) string {
	text, err := s.Publisher.Aside(ctx, r.ConversationID, r.ID)
	if err != nil {
		s.Log.Warn("a notice goes without what was published", "run", r.ID, "error", err)
	}
	return text
}
