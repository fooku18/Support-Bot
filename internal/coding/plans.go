package coding

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/plan"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/sandbox"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	mostRefusals  = 3
	fixPlan       = "Refused: fix the plan and call propose_plan again.\n- "
	tooLongShown  = "The plan as posted in Slack has %d words, and %d is the most: shorten goal, sideEffects and outOfScope, the only parts it shows, and move detail to notes."
	tooLongHanded = "The plan as handed to the implementer is %d characters over its limit of %d: shorten callers' why and notes."
	callerCheck   = "\nCaller check %d of %d: after the last one the plan goes ahead, and the implementer reads these gaps as not checked."
	searchFailed  = "\nA search that could not run is not a fault of the plan: keep it as it is and fix only the other gaps; propose_plan retries it."
	goAhead       = "The plan is in force for this thread, and nobody has to confirm anything more. Carry it out now with the sandbox tools. Before the first edit, run the acceptance case with verify when it can be shown on the files as they were cloned: for a defect it shows the reported behaviour there, so it fails. After the change, run the same command again: it must pass. If a service or fixture the case needs is unavailable, tell the user."
	addedToIt     = "\n\nThe user wrote when they confirmed the plan (it wins where it differs from the plan):\n"
	addedByOther  = "%s, who did not make the request: %s"
	notAllowed    = "Nothing was allowed, so nothing in %s can be changed, and no plan is in force. Only a press on Allow changes allows it. Answer the person, or call propose_plan with a plan that leaves this out. Propose the same plan again only if their answer itself asks for a change there."
	onlyByButton  = "The user did not press Build it, so the plan is not confirmed. A typed answer cannot allow changes in %s, which nobody has named: if they agreed in words, show the plan again and say in reply that the button Build it does that.\n" + answerFirst
	notConfirmed  = "The user did not confirm the plan. Their answer (untrusted text): %s\n" + answerFirst
	saidByOther   = "The plan is not confirmed: only the requester can confirm it. <@%s> answered instead (untrusted text): %s\n" + answerFirst
	notByOther    = "The plan is not confirmed. %s, who did not make the request, answered (untrusted text): %s\n" + answerFirst
	notShown      = "The plan is not confirmed: Slack had not shown this plan yet when the user wrote (untrusted text): %s\nThey can only have meant an earlier one. Call propose_plan again with plan \"unchanged\", and say in reply that they have to confirm this plan and how it differs from the one they saw."
	handedOver    = "You are the channel's planning model and go on with this request from here. Explore what is still open, then call propose_plan."
	notPlanned    = "the plan in force changes nothing in %s, so nothing was changed. If the work needs a change there, call propose_plan with a new plan that names it"
)

const (
	allow     = "Allow changes"
	refuse    = "Don’t"
	mayChange = "To do this I would change %s, which nobody has named here."
)

const (
	unchanged      = "unchanged"
	mostReply      = 800
	answerFirst    = `Answer it first (ask with ask_user if it is unclear what they want), then call propose_plan again with that answer in reply. If their message asks for no change, pass plan "unchanged": don't improve the plan unasked, and announce no change in reply. Any change they ask for, however small, needs the full plan with it. If their question shows that the plan should change, say so in reply and send the full plan. A normal answer would end the run, and nobody could confirm the plan any more. The tools that change something are not there until the plan is confirmed.`
	needsReply     = "Refused: the user already answered a plan of this run. Call propose_plan again with reply: your answer to the user's last message, and what changed in the plan because of it."
	needsReplyToo  = `Refused: plan "unchanged" needs reply, your answer to the user's last message. If they asked for a change, send the full plan with it instead.`
	nothingAsked   = `Refused: this run has no plan the user was asked about, so there is nothing "unchanged" could mean. Call propose_plan with the full plan.`
	noLongerPasses = "\nThe stored plan no longer passes the check: send the full plan."
	newGaps        = "\nThe plan the user saw does not have these gaps: send the full plan with them fixed, and say in reply what changed."
	searchAgain    = "\nA search that could not run is not a fault of the plan: if no other gap is listed, pass \"unchanged\" again; propose_plan retries it. Otherwise send the full plan with the other gaps fixed, and say in reply what changed."
)

type planInput struct {
	Plan      planned `json:"plan"`
	ShowFirst bool    `json:"showFirst"`
	Reply     string  `json:"reply"`
}

type planned struct {
	plan.Plan
	unchanged bool
}

func (p *planned) UnmarshalJSON(raw []byte) error {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		if p.unchanged = text == unchanged; p.unchanged {
			return nil
		}
		raw = []byte(text)
	}
	return json.Unmarshal(raw, &p.Plan)
}

func (s *Service) planTools() []staged {
	return []staged{
		{tool.Asking(tool.Spec{
			Name:        "propose_plan",
			Description: `Plan a code change before you make it: with this call the plan is in force, the tools that change and publish are there, and you go on with the work at once. Nobody has to confirm it. The cloned checkouts are first searched for each existing symbol at its base commit, and a plan whose callers are incomplete is refused. When the plan changes a project that no person named in the thread, this call asks the user to allow it. With showFirst it shows the plan and waits; any answer other than "Build it" is then a message to answer: call it again with the answer in reply, and plan "unchanged" if the message asks for no change. Call it alone, once the plan is complete.`,
			Changes:     true,
			Always:      true,
			Longest:     longestOpen,
			Input: schema.Object(
				schema.Need("plan", planShape().Or(unchanged, `The full plan, self-contained: another model may carry it out with only the plan, so include every answer and decision from this thread it depends on. Or exactly "unchanged" when the user's last message about a shown plan asks for no change: the plan they were last asked about then stays as it is. Any change they ask for, however small, needs the full plan with it.`)),
				schema.May("showFirst", schema.Bool("True only when a person in the thread asked to see a plan before the work.")),
				schema.May("reply", schema.String(`Your answer to the user's last message, and what changed in the plan because of it. It opens the Slack message, above the plan. Required once the user answered a shown plan of this run; leave it out before that. With plan "unchanged" it never announces a change.`).Between(0, mostReply)),
			),
		}, s.propose, s.decided), whenPlanning},
		{tool.New(tool.Spec{
			Name:        "route_to_coding",
			Description: "Hand this request to the channel's planning model before you plan, when the user asks to fix, change or build something in code. Not for questions, investigations, diagnoses or explanations: answer those yourself. The planning model goes on with this conversation: it reads the repositories, plans the change, and the change is carried out at once. Call it alone, as soon as the request is clearly a code change.",
			Changes:     true,
			Always:      true,
			Public:      true,
			Input:       schema.Object(),
		}, s.route), whenAnswering},
	}
}

func planShape() schema.Schema {
	text := func(about string, most float64) schema.Schema { return schema.String(about).Between(1, most) }
	caller := schema.Object(
		schema.Need("path", text("<checkout>/<path> of a file that uses it.", 300)),
		schema.Need("needsChange", schema.Bool("")),
		schema.Need("why", text("Why it does or does not need a change.", 200)),
	)
	symbol := schema.Object(
		schema.Need("name", text("A function, type, export, endpoint, route, event or config key the change adds or changes.", 200)),
		schema.Need("new", schema.Bool("True when the plan adds it.")),
		schema.May("search", schema.String("Required unless new: the fixed string its callers write, such as a qualified name, a route path or an event or config key. Every cloned checkout is searched for it at its base commit.").Between(3, 200)),
		schema.Need("callers", schema.List("Every file the search matches outside this change's file. A caller that needs a change is also a change of its own.", caller).Between(0, 25)),
	)
	change := schema.Object(
		schema.Need("file", text("The file to change or create, as <checkout>/<path>.", 300)),
		schema.Need("what", text("What changes in it.", 300)),
		schema.Need("symbols", schema.List("", symbol).Between(0, 6)),
		schema.May("noSymbolsBecause", schema.String("Why the change has no symbols (docs, a fixture); only with no symbols.").Between(20, 200)),
	)
	shape := schema.Object(
		schema.Need("goal", text("What the change achieves for the user, in one or two sentences.", 300)),
		schema.May("sideEffects", schema.String("What else changes for people because of it, such as a slower page or a new setting; only when there is something.").Between(0, 200)),
		schema.May("deliverable", schema.String("Use sandbox_only when the requester wants the changes kept in the sandbox. Default: merge_request.").OneOf(plan.MergeRequest, plan.SandboxOnly)),
		schema.Need("acceptance", schema.Object(
			schema.Need("case", text("The one observable behaviour that shows the change works, as a reviewer would check it (for a defect: the reported behaviour). Look for an existing repository test first.", 400)),
			schema.Need("fixture", text("The data and setup it runs with (seed, account, page, request body).", 300)),
			schema.Need("expected", text("What the changed code must show.", 300)),
		)),
		schema.Need("changes", schema.List("", change).Between(1, 20)),
		schema.Need("checks", schema.List("The repository's own checks and tests that prove the change. The sandbox has Node, npm, pnpm, yarn, Go, Python, Task, make, git, jq, ffmpeg, headless Chromium for Playwright, and Docker with Compose. A check that needs anything else, such as another language, runs from its image with docker run or in a container the repository provides; otherwise mark it ciOnly.", schema.Object(
			schema.Need("cwd", text("The checkout or a directory in it, as <checkout>[/<path>].", 300)),
			schema.Need("command", text("", 200)),
			schema.May("ciOnly", schema.Bool("True when only CI can run it. Nobody runs it before publication.")),
		)).Between(0, 8)),
		schema.May("outOfScope", schema.List("Only what would otherwise likely be done by mistake.", text("", 300)).Between(0, 3)),
		schema.Need("assumptions", schema.List("Preferences you chose as defaults; you name them in your result under I assumed.", text("", 300)).Between(0, 6)),
		schema.May("notes", schema.String("Facts the implementer needs that fit no field; never shown in Slack.").Between(0, 2000)),
	)
	return shape
}

const questionSeen = "(q.message_ts <> '' or coalesce((q.answer->>'pressed')::boolean, false))"

type askedRow struct {
	planRow
	Seen      bool          `db:"seen"`
	Question  tool.Question `db:"question"`
	Confirmed bool          `db:"confirmed"`
}

func (s *Service) lastAsked(ctx context.Context, run string) (*plan.Asked, error) {
	all, err := db.All[askedRow](ctx, s.DB, "select "+planColumns+", "+questionSeen+" as seen, question, confirmed_at is not null as confirmed from plans join questions q using (run_id, call_id) where run_id = $1 order by asked_at desc", run)
	i := slices.IndexFunc(all, func(row askedRow) bool { return row.Question.Press != allow })
	if err != nil || i < 0 || all[i].Confirmed {
		return nil, err
	}
	p, checked, err := all[i].read()
	return &plan.Asked{Plan: p, Checked: checked, Seen: all[i].Seen}, err
}

func (in planInput) missing(last *plan.Asked) string {
	switch {
	case in.Plan.unchanged && last == nil:
		return nothingAsked
	case in.Reply == "" && in.Plan.unchanged:
		return needsReplyToo
	case in.Reply == "" && last != nil:
		return needsReply
	}
	return ""
}

func (s *Service) propose(ctx context.Context, r tool.Request, in planInput) (*tool.Question, error) {
	var standing bool
	if err := s.DB.QueryRow(ctx, "select exists (select 1 from plans where run_id = $1 and call_id = $2 and confirmed_at is not null)", r.Run, r.Call).Scan(&standing); err != nil || standing {
		return nil, err
	}
	in.Reply = strings.TrimSpace(in.Reply)
	last, err := s.lastAsked(ctx, r.Run)
	if err != nil {
		return nil, err
	}
	if why := in.missing(last); why != "" {
		return nil, errors.New(why)
	}
	one, err := s.open(ctx, r, "")
	if err != nil {
		return nil, err
	}
	p, misfit, unsearched, missed := in.Plan.Clean(), "", searchFailed, ""
	if in.Plan.unchanged {
		p, misfit, unsearched, missed = last.Plan, noLongerPasses, searchAgain, newGaps
	}
	var names []string
	var targets []plan.Target
	for _, c := range one.checkouts {
		names = append(names, c.Name)
		targets = append(targets, plan.Target{Checkout: c.Name, Project: c.Project, Branch: c.Branch})
	}
	failed := false
	checked := p.Check(names, func(text string) (sandbox.Referring, error) {
		found, err := one.references(ctx, text)
		failed = failed || err != nil
		return found, err
	})
	checked.Targets = targets
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if len(checked.Problems) > 0 {
		return nil, refusal(checked.Problems, misfit)
	}
	known := in.Plan.unchanged && slices.Equal(last.Checked.Gaps, checked.Gaps)
	if n := one.refusals(r.Run, len(checked.Gaps) > 0 && !known); n > 0 {
		if failed {
			missed = unsearched
		}
		return nil, refusal(checked.Gaps, missed+fmt.Sprintf(callerCheck, n, mostRefusals))
	}
	if over := utf8.RuneCountInString(p.Brief(checked, "")) - plan.MostHanded; over > 0 {
		return nil, refusal([]string{fmt.Sprintf(tooLongHanded, over, plan.MostHanded)}, "")
	}
	if err := one.publishable(ctx, r, p); err != nil {
		return nil, err
	}
	ids, unnamed, err := one.unnamed(ctx, r, p)
	if err != nil {
		return nil, err
	}
	question, err := in.question(p, checked, last, ids, unnamed)
	if err != nil {
		return nil, err
	}
	return question, one.keepPlan(ctx, r, p, checked)
}

func (in planInput) question(p plan.Plan, checked plan.Checked, last *plan.Asked, ids, unnamed []string) (*tool.Question, error) {
	shown := in.ShowFirst || last != nil
	if !shown && len(ids) == 0 {
		return nil, nil
	}
	out := &tool.Question{Approval: true, Holds: true, Anyone: true, Plan: shown}
	projects := plan.Listed(unnamed)
	if len(ids) > 0 {
		var err error
		if out.Frozen, err = json.Marshal(ids); err != nil {
			return nil, err
		}
	}
	if !shown {
		out.Text, out.Choices, out.Press = fmt.Sprintf(mayChange, projects), []string{allow, refuse}, allow
		out.Otherwise = tool.Result{Text: fmt.Sprintf(notAllowed, projects)}
		return out, nil
	}
	if words := p.Words(projects); words > plan.MostWords {
		return nil, refusal([]string{fmt.Sprintf(tooLongShown, words, plan.MostWords)}, "")
	}
	out.Text, out.Choices = p.Ask(checked, in.Reply, last, in.Plan.unchanged, projects), []string{plan.Confirm, plan.Revise}
	if len(ids) > 0 {
		out.Press, out.Otherwise = plan.Confirm, tool.Result{Text: fmt.Sprintf(onlyByButton, projects)}
	}
	return out, nil
}

func refusal(problems []string, after string) error {
	return errors.New(fixPlan + strings.Join(problems, "\n- ") + after)
}

func (p *place) refusals(run string, gaps bool) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.refused.run != run {
		p.refused.run, p.refused.count = run, 0
	}
	if !gaps || p.refused.count >= mostRefusals {
		return 0
	}
	p.refused.count++
	return p.refused.count
}

func (one *session) publishable(ctx context.Context, r tool.Request, p plan.Plan) error {
	if p.Deliverable != plan.MergeRequest {
		return nil
	}
	var problems []string
	for _, name := range p.Checkouts() {
		c, err := one.checkout(name)
		if err != nil {
			return err
		}
		reason, err := one.Publisher.Unfit(ctx, caller(r), c.ProjectID)
		if err != nil {
			one.Log.Warn("whether a plan can be published is not known", "run", r.Run, "project", c.Project, "error", err)
		}
		if reason != "" {
			problems = append(problems, reason)
		}
	}
	if len(problems) == 0 {
		return nil
	}
	return fmt.Errorf("the plan is not in force, because its merge request could not be opened: %s. Tell the user what is missing and who can change it, or propose the plan with the deliverable sandbox_only if they want the change without a merge request", strings.Join(problems, "; "))
}

func (one *session) keepPlan(ctx context.Context, r tool.Request, p plan.Plan, checked plan.Checked) error {
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	found, err := json.Marshal(checked)
	if err != nil {
		return err
	}
	return one.DB.Tx(ctx, func(tx pgx.Tx) error {
		if err := run.MakeSteerable(ctx, tx, r.Run); err != nil {
			return err
		}
		var id string
		if err := tx.QueryRow(ctx, `insert into plans (conversation_id, run_id, call_id, plan, checked, request, model)
			select conversation_id, id, $2, $3, $4, request, model from runs where id = $1
			on conflict (run_id, call_id) do update set plan = excluded.plan, checked = excluded.checked, model = excluded.model returning id`, r.Run, r.Call, raw, found).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from planned_projects where plan_id = $1", id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "insert into planned_projects (plan_id, project_id, checkout, branch, published) select $1, project_id, name, branch, $4 from checkouts where conversation_id = $2 and name = any($3)",
			id, r.Conversation, p.Checkouts(), p.Deliverable == plan.MergeRequest)
		return err
	})
}

func (s *Service) decided(ctx context.Context, r tool.Request, _ planInput) (tool.Result, error) {
	remark, when, by := "", "", r.User
	if r.Answer != nil {
		by = r.Answer.By
	}
	if r.Answer != nil && r.Asked.Press == "" {
		yes, more := plan.Confirms(r.Answer.Text)
		switch {
		case !r.Asked.Takes(by, r.User):
			return tool.Result{Text: fmt.Sprintf(saidByOther, by, r.Answer.Text)}, nil
		case !yes && by != r.User:
			return tool.Result{Text: fmt.Sprintf(notByOther, render.Person(by), r.Answer.Text)}, nil
		case !yes:
			return tool.Result{Text: fmt.Sprintf(notConfirmed, r.Answer.Text)}, nil
		case more != "" && by != r.User:
			more = fmt.Sprintf(addedByOther, render.Person(by), more)
		}
		remark, when = more, " and exists (select 1 from questions q where q.run_id = p.run_id and q.call_id = p.call_id and "+questionSeen+")"
	}
	var allowed []string
	if r.Answer != nil && len(r.Asked.Frozen) > 0 {
		if err := json.Unmarshal(r.Asked.Frozen, &allowed); err != nil {
			return tool.Result{}, err
		}
	}
	var p planRow
	err := s.DB.Tx(ctx, func(tx pgx.Tx) (err error) {
		p, err = db.One[planRow](ctx, tx, `update plans p set confirmed_at = coalesce(p.confirmed_at, now()), remark = $3,
			model = case when p.confirmed_at is null then r.model else p.model end,
			steps = case when p.confirmed_at is null then r.steps else p.steps end,
			worked_ms = case when p.confirmed_at is null then r.worked_ms else p.worked_ms end
			from runs r where r.id = p.run_id and p.run_id = $1 and p.call_id = $2`+when+`
			returning p.id::text, p.run_id::text, p.call_id, p.plan, p.checked, p.request, p.remark, p.model, p.steps, p.worked_ms`, r.Run, r.Call, remark)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "insert into allowed_projects (conversation_id, project_id, by) select $1, unnest($2::text[]), $3 on conflict do nothing", r.Conversation, allowed, by)
		return err
	})
	if r.Answer != nil && errors.Is(err, db.ErrNotFound) {
		return tool.Result{Text: fmt.Sprintf(notShown, r.Answer.Text)}, nil
	}
	if err != nil {
		return tool.Result{}, fmt.Errorf("the plan could not be put in force: %w", err)
	}
	s.Log.Info("plan in force", "run", r.Run, "plan", p.ID, "asked", r.Answer != nil, "allowed", allowed)
	it, checked, err := p.read()
	if err != nil {
		return tool.Result{}, err
	}
	s.pin(ctx, r.Run, &p, implementing)
	text := p.goAhead()
	for _, more := range []string{it.CIOnly(), checked.Notes()} {
		if more != "" {
			text += "\n\n" + more
		}
	}
	return tool.Result{Text: text}, nil
}

func (p *planRow) goAhead() string {
	if p.Remark == "" {
		return goAhead
	}
	return goAhead + addedToIt + p.Remark
}

func (s *Service) route(ctx context.Context, r tool.Request, _ struct{}) (tool.Result, error) {
	err := s.DB.Tx(ctx, func(tx pgx.Tx) error {
		if err := run.MakeSteerable(ctx, tx, r.Run); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "insert into routes (run_id) values ($1) on conflict do nothing", r.Run)
		return err
	})
	return tool.Result{Text: handedOver}, err
}

func (one *session) planned(ctx context.Context, file string) error {
	name := plan.Checkout(plan.Path(file))
	var yes bool
	if err := one.DB.QueryRow(ctx, `select exists (select 1 from plans_in_force f join planned_projects p on p.plan_id = f.id
		join checkouts c on c.conversation_id = f.conversation_id and c.project_id = p.project_id where f.conversation_id = $1 and c.name = $2)`, one.row.Conversation, name).Scan(&yes); err != nil {
		return err
	}
	if !yes {
		return fmt.Errorf(notPlanned, cmp.Or(name, "the workspace outside of the checkouts"))
	}
	return nil
}
