package coding

import (
	"context"
	"fmt"

	"lumi/internal/coding/plan"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
)

type phase int

const (
	implementing phase = iota + 1
	verifying
	publishing
	published
)

var phases = map[string]phase{
	"write_file": implementing, "edit_file": implementing, "mkdir": implementing, "delete": implementing,
	"verify": verifying, "publish": publishing,
}

func (s *Service) Calling(ctx context.Context, r run.Run, call llm.Block) {
	at := phases[call.Name]
	if at == 0 || !r.MayChange() || r.Apart() {
		return
	}
	p, err := s.inForce(ctx, r.ConversationID)
	if err != nil {
		s.Log.Warn("the steps of a change are not shown", "run", r.ID, "error", err)
	}
	if p != nil {
		s.pin(ctx, r.ID, p, at)
	}
}

func (s *Service) pin(ctx context.Context, run string, p *planRow, at phase) {
	it, _, err := p.read()
	if err == nil {
		err = s.Pin(ctx, run, checklist(it, at))
	}
	if err != nil && ctx.Err() == nil {
		s.Log.Warn("the steps of a change are not shown", "run", run, "error", err)
	}
}

func checklist(p plan.Plan, at phase) []progress.Step {
	files, requests := "files", "requests"
	if len(p.Files()) == 1 {
		files = "file"
	}
	if len(p.Checkouts()) == 1 {
		requests = "request"
	}
	titles := []string{fmt.Sprintf("Implement changes (%d %s)", len(p.Files()), files), "Verify changes"}
	if p.Deliverable == plan.MergeRequest {
		titles = append(titles, "Publish merge "+requests)
	}
	out := make([]progress.Step, len(titles))
	for i, title := range titles {
		out[i] = progress.Step{Title: title, Status: "pending"}
		switch own := phase(i + 1); {
		case own < at:
			out[i].Status = "done"
		case own == at:
			out[i].Status = "in_progress"
		}
	}
	return out
}
