package run

const (
	Mention  = "mention"
	Reply    = "reply"
	FollowUp = "followup"
)

type Kind struct {
	Asked      bool
	Retry      bool
	Asks       bool
	Correct    bool
	Changes    bool
	Ends       bool
	Unattended bool
}

var kinds = map[string]Kind{
	Mention:  {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:    {Retry: true, Asks: true, Correct: true},
	FollowUp: {Correct: true, Unattended: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) Unattended() bool { return r.kind().Unattended }
