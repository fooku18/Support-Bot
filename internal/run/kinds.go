package run

import "lumi/internal/settings"

const (
	Mention  = "mention"
	Reply    = "reply"
	FollowUp = "followup"
	Schedule = settings.Schedule
	Webhook  = settings.Webhook
)

type Kind struct {
	Asked      bool
	ByPerson   bool
	Retry      bool
	Asks       bool
	Correct    bool
	Changes    bool
	Ends       bool
	Unattended bool
	Quiet      bool
}

var kinds = map[string]Kind{
	Mention:  {Asked: true, ByPerson: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:    {ByPerson: true, Retry: true, Asks: true, Correct: true},
	FollowUp: {Correct: true, Unattended: true},
	Schedule: {Unattended: true},
	Webhook:  {Unattended: true, Quiet: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) ByPerson() bool { return r.kind().ByPerson }

func (r Run) Unattended() bool { return r.kind().Unattended }

func (r Run) InChannel() bool { return r.ThreadTS == "" }
