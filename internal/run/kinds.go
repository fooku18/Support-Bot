package run

import (
	"lumi/internal/access"
	"lumi/internal/settings"
)

const (
	Mention    = "mention"
	BotMention = "bot_mention"
	Reply      = "reply"
	NewMessage = "new_message"
	Alert      = "alert"
	Again      = "again"
	AgainReads = "again_reads"
	AgainOther = "again_other"
	AgainApp   = "again_app"
	Change     = "change"
	Repair     = "repair"
	Comment    = "comment"
	FollowUp   = "followup"
	Schedule   = settings.Schedule
	Webhook    = settings.Webhook
)

type Kind struct {
	Asked      bool
	Retry      bool
	Asks       bool
	Correct    bool
	Changes    bool
	Ends       bool
	Yields     bool
	Late       bool
	Narrow     bool
	Apart      bool
	Unattended bool
	Quiet      bool
	Again      bool
	Repeats    bool
	Borrowed   bool
}

var kinds = map[string]Kind{
	Mention:    {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true, Again: true},
	BotMention: {Retry: true, Asks: true, Correct: true, Changes: true, Ends: true, Again: true},
	Reply:      {Retry: true, Asks: true, Correct: true, Yields: true, Again: true},
	NewMessage: {Retry: true, Asks: true, Correct: true, Yields: true, Again: true},
	Alert:      {Yields: true, Quiet: true, Again: true},
	Again:      {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Late: true, Again: true, Repeats: true},
	AgainReads: {Asked: true, Retry: true, Asks: true, Correct: true, Late: true, Again: true, Repeats: true},
	AgainOther: {Asked: true, Retry: true, Asks: true, Correct: true, Late: true, Again: true, Repeats: true, Borrowed: true},
	AgainApp:   {Asked: true, Late: true, Again: true, Repeats: true, Borrowed: true},
	Change:     {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Late: true},
	Repair:     {Asks: true, Correct: true, Changes: true, Late: true, Narrow: true},
	Comment:    {Asked: true, Changes: true, Narrow: true, Apart: true},
	FollowUp:   {Correct: true, Late: true, Unattended: true},
	Schedule:   {Late: true, Unattended: true},
	Webhook:    {Late: true, Unattended: true, Quiet: true},
}

var beside = []string{FollowUp, Repair, Comment}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) Narrow() bool { return r.kind().Narrow }

func (r Run) Apart() bool { return r.kind().Apart }

func (r Run) Unattended() bool { return r.kind().Unattended }

func (r Run) Unprompted() bool { return r.kind().Unattended || r.kind().Quiet }

func (r Run) Borrowed() bool { return r.kind().Borrowed }

func (r Run) InChannel() bool { return r.ThreadTS == "" }

func (r Run) againFor(user string) string {
	switch {
	case access.IsBot(r.UserID):
		return AgainApp
	case r.UserID != user:
		return AgainOther
	case r.kind().Changes:
		return Again
	}
	return AgainReads
}
