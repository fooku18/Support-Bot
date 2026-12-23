package run

import "lumi/internal/settings"

const (
	Mention  = "mention"
	Reply    = "reply"
	Change   = "change"
	Repair   = "repair"
	Comment  = "comment"
	FollowUp = "followup"
	Schedule = settings.Schedule
	Webhook  = settings.Webhook
)

type Kind struct {
	Asked      bool
	Retry      bool
	Asks       bool
	Correct    bool
	Changes    bool
	Ends       bool
	Late       bool
	Narrow     bool
	Apart      bool
	Unattended bool
	Quiet      bool
}

var kinds = map[string]Kind{
	Mention:  {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:    {Retry: true, Asks: true, Correct: true},
	Change:   {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Late: true},
	Repair:   {Asks: true, Correct: true, Changes: true, Late: true, Narrow: true},
	Comment:  {Asked: true, Changes: true, Narrow: true, Apart: true},
	FollowUp: {Correct: true, Late: true, Unattended: true},
	Schedule: {Late: true, Unattended: true},
	Webhook:  {Late: true, Unattended: true, Quiet: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) Narrow() bool { return r.kind().Narrow }

func (r Run) Apart() bool { return r.kind().Apart }

func (r Run) Unattended() bool { return r.kind().Unattended }

func (r Run) InChannel() bool { return r.ThreadTS == "" }
