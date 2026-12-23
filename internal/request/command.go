package request

import (
	"regexp"
	"strings"

	"lumi/internal/slackapi"
)

const (
	ReplyEvent    = "lumi_reply"
	NewsEvent     = "lumi_news"
	ForkEvent     = "lumi_fork"
	GreetingEvent = "lumi_greeting"
)

var (
	questions = regexp.MustCompile(`(?i)^(help|what can you do here)\s*\??$`)
	quoted    = regexp.MustCompile("^`(![^`]+)`$")
	sentUsing = regexp.MustCompile(`(?:\r\n|[ \t\n])(?:\*Sent using\*|Sent using)[ \t]+<@[UW][A-Z0-9]+(?:\|[^<>\r\n]*)?>\s*$`)
)

func Mention(user string) *regexp.Regexp {
	return regexp.MustCompile(`<@` + regexp.QuoteMeta(user) + `(?:\|[^<>\r\n]*)?>`)
}

func Command(text, botUser string) string {
	line := strings.TrimLeft(text, " \t\r\n")
	at := Mention(botUser).FindStringIndex(line)
	if at == nil || at[0] != 0 {
		return ""
	}
	line = sentUsing.ReplaceAllString(strings.TrimLeft(line[at[1]:], " \t\r\n"), "")
	if bare := strings.TrimSpace(line); questions.MatchString(bare) {
		return "!help"
	} else if m := quoted.FindStringSubmatch(bare); m != nil {
		line = m[1]
	}
	if !strings.HasPrefix(line, "!") {
		return ""
	}
	return slackapi.Unescape(line)
}
