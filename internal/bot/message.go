package bot

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/access"
	"lumi/internal/request"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

type delivery struct {
	Type   string `json:"type"`
	TeamID string `json:"team_id"`
	Event  event  `json:"event"`
}

type event struct {
	slackapi.Message
	Channel     string `json:"channel"`
	Inviter     string `json:"inviter"`
	EventTS     string `json:"event_ts"`
	DeletedTS   string `json:"deleted_ts"`
	ActionToken string `json:"action_token"`
	Changed     *event `json:"message"`
	Previous    *event `json:"previous_message"`
}

func (e event) gone() string {
	if e.Subtype == "message_changed" && e.Changed != nil && e.Changed.Deleted() {
		return e.Changed.TS
	}
	return e.DeletedTS
}

func (e event) direct() bool { return settings.IsDirect(e.Channel) }

func (e event) asks() bool {
	if !e.direct() {
		return e.Type == "app_mention"
	}
	return e.Type == "message" && e.BotID == "" && slices.Contains([]string{"", "file_share", "thread_broadcast"}, e.Subtype)
}

func sender(m slackapi.Message) string { return cmp.Or(m.BotID, m.User) }

const (
	kindMention  = "mention"
	kindReply    = "reply"
	kindNew      = "new"
	kindDeletion = "deletion"
	kindJoined   = "joined"
)

func (d delivery) kind(self settings.Workspace) string {
	e := d.Event
	switch {
	case d.TeamID == "" || e.Channel == "":
		return ""
	case e.Type == "message" && e.gone() != "":
		return kindDeletion
	case e.Type == "member_joined_channel" && e.User == self.BotUserID && e.EventTS != "":
		return kindJoined
	case e.TS == "" || sender(e.Message) == "" || e.User == self.BotUserID || sender(e.Message) == self.BotID:
		return ""
	case e.direct():
		if e.asks() {
			return kindMention
		}
		return ""
	case e.Type == "app_mention":
		return kindMention
	case e.Type != "message" || request.Mention(self.BotUserID).MatchString(e.Text):
		return ""
	}
	switch e.Subtype {
	case "", "bot_message", "file_share", "thread_broadcast":
		if e.ThreadTS == "" || e.ThreadTS == e.TS {
			return kindNew
		}
		return kindReply
	}
	return ""
}

func (d delivery) subject() access.Subject {
	e := d.Event
	if e.Type == "member_joined_channel" {
		return access.Subject{Team: d.TeamID, Channel: e.Channel, Source: e.EventTS}
	}
	s := access.Subject{Team: d.TeamID, Channel: e.Channel, Thread: e.ThreadTS, User: sender(e.Message), Source: e.TS}
	if gone := e.gone(); gone != "" {
		s.Thread, s.Source = "", gone
		if e.Previous != nil {
			s.Thread, s.User = e.Previous.ThreadTS, sender(e.Previous.Message)
		}
	}
	if s.Thread == "" {
		s.Thread = s.Source
	}
	return s
}

type message struct {
	access.Subject
	event     string
	key       string
	bot       string
	mentioned bool
	raw       string
	typed     string
	text      string
	files     int
	command   string
	control   string
	argument  string
	unsure    bool
	dropped   bool
}

var (
	alone     = regexp.MustCompile("(?i)^`?(status|cancel|stop|continue|retry|try again)`?\\s*[.!]?$")
	answering = regexp.MustCompile(`(?is)^continue\s+(.+)$`)
)

const (
	controlStatus   = "status"
	controlCancel   = "cancel"
	controlStop     = "stop"
	controlContinue = "continue"
	controlRetry    = "retry"
	controlTryAgain = "try again"
	controlAnswer   = "answer"
)

func read(d delivery, event, botUser string) message {
	_, place, _ := strings.Cut(event, ":")
	m := message{Subject: d.subject(), event: event, key: "message:" + place, bot: botUser, mentioned: d.Event.asks(), raw: d.Event.Content(), typed: d.Event.Text, files: len(d.Event.Files)}
	m.text = slackapi.WithoutAttribution(request.Mention(botUser).ReplaceAllString(d.Event.ContentWithoutAttribution(), ""))
	if m.mentioned {
		m.command = request.Command(d.Event.Text, botUser, m.Direct())
	}
	if m.files > 0 || m.command != "" {
		return m
	}
	if found := alone.FindStringSubmatch(m.text); found != nil {
		m.control = strings.ToLower(found[1])
	} else if found := answering.FindStringSubmatch(m.text); found != nil {
		m.control, m.argument = controlAnswer, found[1]
	}
	return m
}

func (m message) triesAgain() bool {
	return m.control == controlContinue || m.control == controlRetry || m.control == controlTryAgain
}

func (m message) isNew() bool { return strings.HasPrefix(m.event, kindNew+":") }

func (m message) ignored() bool {
	return strings.HasPrefix(m.text, "!") || m.text == "" && m.files == 0
}

const somebody = `<@[UW][A-Z0-9]+(?:\|[^>]*)?>|<!subteam\^[A-Z0-9]+(?:\|[^>]*)?>`

var (
	addressing = regexp.MustCompile(somebody)
	opensWith  = regexp.MustCompile(`^\s*(?:` + somebody + `)`)
)

func (m message) toSomebodyElse() bool {
	for line := range strings.Lines(slackapi.WithoutAttribution(m.typed)) {
		if !strings.HasPrefix(strings.TrimSpace(line), "&gt;") && addressing.MatchString(line) {
			return true
		}
	}
	return false
}

func (m message) opensWithSomebodyElse() bool {
	return !m.IsBot() && opensWith.MatchString(slackapi.WithoutAttribution(m.typed))
}
