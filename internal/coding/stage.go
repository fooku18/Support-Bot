package coding

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/plan"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type stage int

const (
	nothing stage = iota
	answering
	planning
	changing
)

type planRow struct {
	ID       string          `db:"id"`
	RunID    string          `db:"run_id"`
	CallID   string          `db:"call_id"`
	Plan     json.RawMessage `db:"plan"`
	Checked  json.RawMessage `db:"checked"`
	Request  string          `db:"request"`
	Remark   string          `db:"remark"`
	Model    string          `db:"model"`
	Steps    int             `db:"steps"`
	WorkedMS int64           `db:"worked_ms"`
}

const planColumns = "id::text, run_id::text, call_id, plan, checked, request, remark, model, steps, worked_ms"

type standing struct {
	stage
	asked     bool
	person    bool
	reach     bool
	routed    bool
	proposed  bool
	published bool
	model     string
	plan      *planRow
}

func (s *Service) inForce(ctx context.Context, conversation string) (*planRow, error) {
	row, err := db.One[planRow](ctx, s.DB, "select "+planColumns+" from plans_in_force where conversation_id = $1", conversation)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	return &row, err
}

func (s *Service) stands(ctx context.Context, r run.Run, channel settings.Channel) (now standing, err error) {
	now.asked, now.person = !r.Unprompted(), !r.Subject().IsBot()
	if r.Direct() {
		return now, nil
	}
	if now.reach, err = s.Publisher.Reach(ctx, Caller{Team: r.TeamID, Channel: r.ChannelID, Run: r.ID}); err != nil {
		return now, err
	}
	if now.plan, err = s.inForce(ctx, r.ConversationID); err != nil {
		return now, err
	}
	if err := s.DB.QueryRow(ctx, `select exists (select 1 from routes join runs on runs.id = run_id where conversation_id = $1 and not dropped_since(run_id)),
		exists (select 1 from publications where conversation_id = $1), exists (select 1 from plans join questions using (run_id, call_id) where run_id = $2)`,
		r.ConversationID, r.ID).Scan(&now.routed, &now.published, &now.proposed); err != nil {
		return now, err
	}
	answers := s.Models.Model(channel.Model).Key
	plans := s.Models.Model(cmp.Or(channel.PlanningModel, channel.CodingModel, channel.Model)).Key
	codes := s.Models.Model(cmp.Or(channel.CodingModel, channel.PlanningModel, channel.Model)).Key
	switch {
	case now.plan != nil:
		now.stage, now.model = changing, codes
	case now.routed:
		now.stage, now.model = planning, plans
	case !now.reach:
	case plans == answers || now.proposed:
		now.stage = planning
		if r.Model == codes {
			now.model = plans
		}
	default:
		now.stage = answering
	}
	return now, nil
}

func (now standing) lets(r run.Run) bool { return r.MayChange() && (now.plan != nil || now.person) }

func (s *Service) Stage(standard run.Limits) run.Staging {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (run.Stage, error) {
		now, err := s.stands(ctx, r, channel)
		out := run.Stage{Limits: standard, Model: now.model, Coding: now.reach && now.lets(r)}
		if err != nil || now.plan == nil || r.Apart() {
			return out, err
		}
		if now.plan.RunID == r.ID {
			out.Limits.Steps += now.plan.Steps
			out.Limits.Work += time.Duration(now.plan.WorkedMS) * time.Millisecond
		}
		brief, err := now.plan.brief()
		out.Begins = &run.Beginning{Run: now.plan.RunID, Call: now.plan.CallID, Text: brief, Afresh: now.model != now.plan.Model}
		return out, err
	}
}

func (p *planRow) read() (plan.Plan, plan.Checked, error) {
	var it plan.Plan
	var checked plan.Checked
	return it, checked, errors.Join(json.Unmarshal(p.Plan, &it), json.Unmarshal(p.Checked, &checked))
}

func (p *planRow) brief() (string, error) {
	it, checked, err := p.read()
	if err != nil {
		return "", err
	}
	return it.Brief(checked, strings.TrimPrefix(p.Request, run.RetryPrefix)) + "\n\n" + p.goAhead(), nil
}

func (s *Service) Offer(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
	now, err := s.stands(ctx, r, channel)
	if err != nil || !now.reach || r.Unattended() {
		return tool.Offered{}, err
	}
	var out tool.Offered
	if now.asked {
		out.System = []string{prompt(r, now.stage, now.lets(r), channel.AutoReplies)}
	}
	if now.lets(r) && !r.Narrow() {
		out.Searches = 1
	}
	for _, t := range s.tools {
		if !t.in(now) || r.Narrow() && slices.Contains(beyondProject, t.Name) {
			continue
		}
		out.Tools = append(out.Tools, t.Tool)
	}
	return out, nil
}

var beyondProject = []string{"clone_repository", "provide_git_dependency", "provide_attachment", "propose_plan", "route_to_coding", "offer_change", "close_merge_request", "reopen_merge_request"}

func (s *Service) bound(ctx context.Context, run, project string) error {
	var only string
	err := s.DB.QueryRow(ctx, "select project from bound b join publications p using (project_id) join runs r on r.id = b.run_id and r.conversation_id = p.conversation_id where b.run_id = $1 and b.project_id <> $2", run, project).Scan(&only)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err == nil {
		err = fmt.Errorf(otherProject, only)
	}
	return err
}

type staged struct {
	tool.Tool
	in func(now standing) bool
}

func whenAsked(now standing) bool { return now.asked }

func whenChanging(now standing) bool { return now.asked && now.stage == changing }

func whenPlanning(now standing) bool { return now.asked && now.person && now.stage >= planning }

func whenAnswering(now standing) bool { return now.asked && now.person && now.stage == answering }
