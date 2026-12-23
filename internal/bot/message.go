package bot

import (
	"regexp"
	"strings"

	"lumi/internal/access"
	"lumi/internal/request"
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

const (
	kindMention  = "mention"
	kindReply    = "reply"
	kindDeletion = "deletion"
	kindJoined   = "joined"
)

func (d delivery) kind(botUser string) string {
	e := d.Event
	switch {
	case d.TeamID == "" || e.Channel == "":
		return ""
	case e.Type == "message" && e.gone() != "":
		return kindDeletion
	case e.Type == "member_joined_channel" && e.User == botUser && e.EventTS != "":
		return kindJoined
	case e.User == "" || e.User == botUser || e.BotID != "" || e.TS == "":
		return ""
	case e.Type == "app_mention":
		return kindMention
	case e.Type != "message" || e.ThreadTS == "" || e.ThreadTS == e.TS || request.Mention(botUser).MatchString(e.Text):
		return ""
	case e.Subtype == "" || e.Subtype == "file_share" || e.Subtype == "thread_broadcast":
		return kindReply
	}
	return ""
}

func (d delivery) subject() access.Subject {
	e := d.Event
	if e.Type == "member_joined_channel" {
		return access.Subject{Team: d.TeamID, Channel: e.Channel, Source: e.EventTS}
	}
	s := access.Subject{Team: d.TeamID, Channel: e.Channel, Thread: e.ThreadTS, User: e.User, Source: e.TS}
	if gone := e.gone(); gone != "" {
		s.Thread, s.Source = "", gone
		if e.Previous != nil {
			s.Thread, s.User = e.Previous.ThreadTS, e.Previous.User
		}
	}
	if s.Thread == "" {
		s.Thread = s.Source
	}
	return s
}

type message struct {
	access.Subject
	key       string
	bot       string
	mentioned bool
	raw       string
	text      string
	files     bool
	command   string
	control   string
	argument  string
}

var (
	attribution = regexp.MustCompile(`(?i)\*?Sent using\*?\s*<@[UW][A-Z0-9]+(\|[^>]*)?>`)
	alone       = regexp.MustCompile("(?i)^`?(status|cancel|stop|continue|retry|try again)`?\\s*[.!]?$")
	answering   = regexp.MustCompile(`(?is)^continue\s+(.+)$`)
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
	m := message{Subject: d.subject(), key: "message:" + place, bot: botUser, mentioned: d.Event.Type == "app_mention", raw: d.Event.Content(), files: len(d.Event.Files) > 0}
	m.text = strings.TrimSpace(attribution.ReplaceAllString(request.Mention(botUser).ReplaceAllString(m.raw, ""), ""))
	if m.mentioned {
		m.command = request.Command(d.Event.Text, botUser)
	}
	if m.files || m.command != "" {
		return m
	}
	if found := alone.FindStringSubmatch(m.text); found != nil {
		m.control = strings.ToLower(found[1])
	} else if found := answering.FindStringSubmatch(m.text); found != nil {
		m.control, m.argument = controlAnswer, found[1]
	}
	return m
}
