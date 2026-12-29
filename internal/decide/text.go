package decide

import (
	"cmp"
	"fmt"
	"regexp"
	"strings"

	"lumi/internal/render"
	"lumi/internal/slackapi"
)

const (
	before        = 8
	mostOfNew     = 2_000
	mostOfEarlier = 500
)

type Said struct {
	By   string
	Own  bool
	App  bool
	Text string
}

type Thread struct {
	Bot     string
	Earlier []Said
	Newest  Said
}

func (t Thread) text() string {
	names := map[string]string{t.Newest.By: "Writer"}
	who := func(s Said) string {
		switch {
		case s.Own:
			return "Assistant"
		case names[s.By] != "":
			return names[s.By]
		case s.App || s.By == "":
			return "App"
		}
		names[s.By] = "Colleague " + string(rune('@'+len(names)))
		return names[s.By]
	}
	earlier := t.Earlier[max(0, len(t.Earlier)-before):]
	for _, s := range earlier {
		who(s)
	}
	names[t.Bot] = "Assistant"
	named := func(id, _ string) string {
		if name := names[id]; name != "" {
			return "@" + name
		}
		return "@someone-else"
	}
	var lines []string
	for _, s := range earlier {
		if text := oneSaid(s.Text, named, mostOfEarlier); text != "" {
			lines = append(lines, "["+who(s)+"] "+text)
		}
	}
	history := "The thread has no earlier messages to show."
	if len(lines) > 0 {
		history = fmt.Sprintf("Thread, oldest first (the last %d messages before the newest):\n%s", len(lines), strings.Join(lines, "\n"))
	}
	return history + "\n\nNewest message, from Writer:\n" + oneSaid(t.Newest.Text, named, mostOfNew)
}

type New struct {
	App          bool
	Channel      string
	Instructions string
	Text         string
	Files        int
}

func (n New) text() string {
	instructions := "The channel has no instructions."
	if text := strings.TrimSpace(n.Instructions); text != "" {
		instructions = "<channel_instructions>\n" + text + "\n</channel_instructions>"
	}
	named := func(_, label string) string { return "@" + cmp.Or(label, "someone") }
	message := fakeTag.ReplaceAllString(oneSaid(n.Text, named, mostOfNew), "‹$1")
	if n.Files > 0 {
		message = strings.TrimSpace(fmt.Sprintf("%s\nAttached files: %d", message, n.Files))
	}
	return "Channel: #" + n.Channel + "\n\n" + instructions + "\n\n<message>\n" + message + "\n</message>"
}

var (
	fakeTag     = regexp.MustCompile(`(?i)<(\s*/?\s*(?:message|channel_instructions))`)
	person      = regexp.MustCompile(`<@([UW][A-Z0-9]+)(?:\|([^>]*))?>`)
	group       = regexp.MustCompile(`<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>`)
	everybody   = regexp.MustCompile(`<!(channel|here|everyone)(?:\|[^>]*)?>`)
	labelled    = regexp.MustCompile(`<https?://[^\s<>|]*\|([^>]+)>`)
	plainLink   = regexp.MustCompile(`<(https?://[^\s<>|]*)>`)
	afterLabel  = regexp.MustCompile(`(\S) \(https?://[^\s()]*\)`)
	newLine     = regexp.MustCompile(`\r\n?|[\v\f\x{85}\x{2028}\x{2029}]`)
	continuance = "\n  "
)

func oneSaid(text string, named func(id, label string) string, most int) string {
	text = slackapi.WithoutAttribution(text)
	text = person.ReplaceAllStringFunc(text, func(m string) string {
		found := person.FindStringSubmatch(m)
		return named(found[1], found[2])
	})
	text = group.ReplaceAllStringFunc(text, func(m string) string {
		return cmp.Or(group.FindStringSubmatch(m)[1], "@a-team")
	})
	text = everybody.ReplaceAllString(text, "@$1")
	text = plainLink.ReplaceAllString(labelled.ReplaceAllString(text, "$1"), "$1")
	text = afterLabel.ReplaceAllString(text, "$1")
	text = strings.TrimSpace(newLine.ReplaceAllString(text, "\n"))
	return strings.ReplaceAll(render.Head(text, most), "\n", continuance)
}
