package run

import "lumi/internal/settings"

const (
	Mention  = "mention"
	Reply    = "reply"
	FollowUp = "followup"
	Schedule = settings.Schedule
	Webhook  = settings.Webhook
	Ask      = "ask"
)

type Kind struct {
	Asked      bool
	Retry      bool
	Asks       bool
	Correct    bool
	Changes    bool
	Ends       bool
	Unattended bool
	Quiet      bool
}

var kinds = map[string]Kind{
	Mention:  {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:    {Retry: true, Asks: true, Correct: true},
	FollowUp: {Correct: true, Unattended: true},
	Schedule: {Unattended: true},
	Webhook:  {Unattended: true, Quiet: true},
	Ask:      {Asks: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) purpose() string {
	if r.Kind == Ask {
		return "ask"
	}
	return "run"
}

func (r Run) Unattended() bool { return r.kind().Unattended }

func (r Run) InChannel() bool { return r.ThreadTS == "" }
