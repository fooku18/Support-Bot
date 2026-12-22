package run

import (
	"embed"
	"fmt"
	"strings"
	"text/template"
	"time"
)

//go:embed prompts/*.md
var promptFiles embed.FS

var prompts = template.Must(template.New("").Option("missingkey=error").ParseFS(promptFiles, "prompts/*.md"))

type promptValues struct {
	MaxSteps, Seconds int
	Work              string
}

func fill(values promptValues, names ...string) string {
	parts := make([]string, 0, len(names))
	for _, name := range names {
		var b strings.Builder
		if err := prompts.ExecuteTemplate(&b, name+".md", values); err != nil {
			panic(fmt.Sprintf("prompt %s: %v", name, err))
		}
		parts = append(parts, strings.TrimSpace(b.String()))
	}
	return strings.Join(parts, "\n\n")
}

func instructions(l Limits, channel string) []string {
	out := []string{fill(promptValues{MaxSteps: l.Steps, Seconds: int(l.Work / time.Second), Work: "reading"},
		"role", "decide", "investigate", "ask", "owners", "reply")}
	if text := strings.TrimSpace(channel); text != "" {
		out = append(out, "## Channel instructions\n\n"+text)
	}
	return out
}

func opening(channel, user string, now time.Time, zone string) string {
	at := now.UTC().Format("2006-01-02T15:04Z")
	if loc, err := time.LoadLocation(zone); err == nil && zone != "" {
		at += fmt.Sprintf(" (%s: %s)", zone, now.In(loc).Format("2006-01-02 15:04"))
	}
	return fmt.Sprintf("Slack channel: #%s. Requester: <@%s>. Current time: %s.\n\n", channel, user, at)
}
