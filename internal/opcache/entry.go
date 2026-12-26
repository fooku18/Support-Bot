package opcache

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"lumi/internal/redact"
)

const (
	usualHours     = 24
	mostHours      = 48
	longestSummary = 300
	resolvedStays  = 6 * time.Hour
	triageStays    = 48 * time.Hour
)

type input struct {
	Key      string `json:"entity_key"`
	Status   string
	Summary  string
	Hours    *int `json:"ttl_hours"`
	Here     bool `json:"channel_only"`
	ByPerson bool `json:"stated_by_person"`
}

type refused string

func (r refused) Error() string { return string(r) }

var (
	keyShape  = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{1,79}$`)
	broadcast = regexp.MustCompile(`(?i)<!\s*(here|channel|everyone|group)(?:[\s|^\\][^<>]*)?>`)
)

func (in input) entry(may rights, channel string) (note, time.Duration, error) {
	n := note{Key: strings.ToLower(strings.TrimSpace(in.Key)), Status: in.Status, Kind: botTriage}
	if !keyShape.MatchString(n.Key) {
		return n, 0, refused("Give `entity_key` as 2 to 80 of the characters a-z, 0-9, `.`, `_`, `:`, `/` and `-`, beginning with a letter or a digit, for example service:checkout.")
	}
	if redact.Secrets(in.Key) != in.Key || redact.Secrets(n.Key) != n.Key {
		return n, 0, refused("The `entity_key` looks like a secret. Name the service or the system instead.")
	}
	cleaned := clean(in.Summary)
	n.Summary = clean(redact.Secrets(clean(redact.Secrets(in.Summary))))
	if length := max(utf8.RuneCountInString(cleaned), utf8.RuneCountInString(n.Summary)); n.Summary == "" || length > longestSummary {
		return n, 0, refused(fmt.Sprintf("Give a `summary` of 1 to %d characters; this one has %d. Nothing was recorded.", longestSummary, length))
	}
	hours := usualHours
	if in.Hours != nil {
		hours = *in.Hours
	}
	stays := time.Duration(hours) * time.Hour
	if n.Status == resolved {
		stays = min(stays, resolvedStays)
	}
	if in.ByPerson && may.person {
		n.Kind = humanStated
	}
	if may.private || in.Here {
		n.Channel = channel
	}
	return n, stays, nil
}

func clean(text string) string {
	text = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if (r < ' ' || r == 0x7f) && !unicode.IsSpace(r) {
			return -1
		}
		return r
	}, text)), " ")
	for broadcast.MatchString(text) {
		text = broadcast.ReplaceAllString(text, "$1")
	}
	return text
}
