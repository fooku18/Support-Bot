package run

import (
	"maps"
	"slices"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/settings"
	"lumi/internal/tool"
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
	Steer      = "steer"
	FollowUp   = "followup"
	Schedule   = settings.Schedule
	Webhook    = settings.Webhook
	Ask        = "ask"
)

type Kind struct {
	Asked      bool
	Links      bool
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
	Mention:    {Asked: true, Links: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true, Again: true},
	BotMention: {Links: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true, Again: true},
	Reply:      {Links: true, Retry: true, Asks: true, Correct: true, Yields: true, Again: true},
	NewMessage: {Links: true, Retry: true, Asks: true, Correct: true, Yields: true, Again: true},
	Alert:      {Links: true, Retry: true, Yields: true, Again: true},
	Again:      {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Late: true, Again: true, Repeats: true},
	AgainReads: {Asked: true, Retry: true, Asks: true, Correct: true, Late: true, Again: true, Repeats: true},
	AgainOther: {Asked: true, Retry: true, Asks: true, Correct: true, Late: true, Again: true, Repeats: true, Borrowed: true},
	AgainApp:   {Asked: true, Retry: true, Late: true, Again: true, Repeats: true, Borrowed: true},
	Change:     {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Late: true},
	Repair:     {Asks: true, Correct: true, Changes: true, Late: true, Narrow: true},
	Comment:    {Asked: true, Changes: true, Narrow: true, Apart: true},
	Steer:      {Asked: true, Links: true, Retry: true, Asks: true, Correct: true, Changes: true, Again: true},
	FollowUp:   {Correct: true, Late: true, Unattended: true},
	Schedule:   {Late: true, Unattended: true},
	Webhook:    {Late: true, Unattended: true, Quiet: true},
	Ask:        {Links: true, Asks: true},
}

var (
	NoMessage = kindsThat(func(k Kind) bool { return k.Unattended || k.Narrow })
	unasked   = kindsThat(func(k Kind) bool { return k.Unattended || k.Apart })
	apart     = kindsThat(func(k Kind) bool { return k.Apart })
	endsPlan  = kindsThat(func(k Kind) bool { return k.Changes && !k.Narrow })
	steering  = kindsThat(func(k Kind) bool { return k.Changes && !k.Narrow && k.Asked })
)

func kindsThat(are func(Kind) bool) []string {
	names := slices.Collect(maps.Keys(kinds))
	return slices.DeleteFunc(names, func(name string) bool { return !are(kinds[name]) })
}

func (r Run) Direct() bool { return settings.IsDirect(r.ChannelID) }

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) IsMessage() bool { return !slices.Contains(NoMessage, r.Kind) }

func (r Run) SendsLinks() bool { return r.kind().Links }

func (r Run) mayAsk() bool { return r.kind().Asks && !r.Borrowed() && !r.Subject().IsBot() }

func (r Run) Belongs(user string) bool {
	return r.UserID == user || r.Subject().IsBot() && !access.IsBot(user)
}

func (r Run) Without(t tool.Tool) bool {
	return t.InThread && r.InChannel() ||
		t.InThreadOrSchedule && r.InChannel() && r.Kind != Schedule ||
		t.Attended && r.Unattended() ||
		t.InName && (r.Borrowed() || r.Guided) ||
		t.ByPerson && (r.Unattended() || r.Borrowed() || r.Subject().IsBot())
}

func (r Run) caller() llm.Caller {
	c := llm.Caller{Purpose: "run", Run: r.ID, Team: r.TeamID, Channel: settings.Profile(r.ChannelID), Thread: r.ThreadTS, User: r.UserID}
	if r.Kind == Ask {
		c.Purpose, c.Thread = Ask, ""
	}
	return c
}

func (r Run) Narrow() bool { return r.kind().Narrow }

func (r Run) Apart() bool { return r.kind().Apart }

func (r Run) Unattended() bool { return r.kind().Unattended }

func (r Run) Unprompted() bool { return r.Unattended() || r.Kind == Alert }

func (r Run) Borrowed() bool { return r.kind().Borrowed }

func (r Run) AfterStop() bool { return r.before != "" }

func (r Run) InChannel() bool { return r.ThreadTS == "" }

func (r Run) againFor(user string) string {
	switch {
	case access.IsBot(r.UserID):
		return AgainApp
	case r.UserID != user:
		return AgainOther
	case r.kind().Changes && r.Kind != Steer && !r.Direct():
		return Again
	}
	return AgainReads
}
