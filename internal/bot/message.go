package bot

import (
	"encoding/json"
	"html"
	"regexp"
	"strings"

	"lumi/internal/access"
)

type delivery struct {
	Type   string `json:"type"`
	TeamID string `json:"team_id"`
	Event  event  `json:"event"`
}

type event struct {
	Type      string            `json:"type"`
	Subtype   string            `json:"subtype"`
	Channel   string            `json:"channel"`
	User      string            `json:"user"`
	BotID     string            `json:"bot_id"`
	Text      string            `json:"text"`
	TS        string            `json:"ts"`
	ThreadTS  string            `json:"thread_ts"`
	Files     []json.RawMessage `json:"files"`
	DeletedTS string            `json:"deleted_ts"`
	Message   *event            `json:"message"`
	Previous  *event            `json:"previous_message"`
}

func (e event) deleted() string {
	if e.Subtype == "message_changed" && e.Message != nil && e.Message.Subtype == "tombstone" {
		return e.Message.TS
	}
	return e.DeletedTS
}

const (
	kindMention  = "mention"
	kindReply    = "reply"
	kindDeletion = "deletion"
)

func (d delivery) kind(botUser string) string {
	e := d.Event
	switch {
	case d.TeamID == "" || e.Channel == "":
		return ""
	case e.Type == "message" && e.deleted() != "":
		return kindDeletion
	case e.User == "" || e.User == botUser || e.BotID != "" || e.TS == "":
		return ""
	case e.Type == "app_mention":
		return kindMention
	case e.Type != "message" || e.ThreadTS == "" || e.ThreadTS == e.TS || botMention(botUser).MatchString(e.Text):
		return ""
	case e.Subtype == "" || e.Subtype == "file_share" || e.Subtype == "thread_broadcast":
		return kindReply
	}
	return ""
}

func (d delivery) subject() access.Subject {
	e := d.Event
	s := access.Subject{Team: d.TeamID, Channel: e.Channel, Thread: e.ThreadTS, User: e.User, Source: e.TS}
	if gone := e.deleted(); gone != "" {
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
	mentioned bool
	raw       string
	text      string
	files     bool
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

func botMention(user string) *regexp.Regexp {
	return regexp.MustCompile(`<@` + regexp.QuoteMeta(user) + `(?:\|[^<>\r\n]*)?>`)
}

func read(d delivery, event, botUser string) message {
	_, place, _ := strings.Cut(event, ":")
	m := message{Subject: d.subject(), key: "message:" + place, mentioned: d.Event.Type == "app_mention", raw: strings.TrimSpace(d.Event.Text), files: len(d.Event.Files) > 0}
	plain := attribution.ReplaceAllString(botMention(botUser).ReplaceAllString(d.Event.Text, ""), "")
	m.text = strings.TrimSpace(html.UnescapeString(plain))
	if m.files {
		return m
	}
	if found := alone.FindStringSubmatch(m.text); found != nil {
		m.control = strings.ToLower(found[1])
	} else if found := answering.FindStringSubmatch(m.text); found != nil {
		m.control, m.argument = controlAnswer, found[1]
	}
	return m
}
