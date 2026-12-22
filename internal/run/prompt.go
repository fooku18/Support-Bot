package run

import (
	"embed"
	"fmt"
	"strings"
	"text/template"
	"time"

	"lumi/internal/settings"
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

func instructions(s Stage, c settings.Channel, memory, before string) []string {
	role, work := "role", "reading"
	if s.Coding {
		role, work = "role-coding", "reading and your work in the sandbox"
	}
	out := []string{fill(promptValues{MaxSteps: s.Limits.Steps, Seconds: int(s.Limits.Work / time.Second), Work: work},
		role, "decide", "investigate", "ask", "owners", "reply")}
	for _, tier := range [][2]string{{"workspace_instructions", c.WorkspaceInstructions}, {"channel_instructions", c.Instructions}, {"channel_memory", memory}} {
		if text := strings.TrimSpace(tier[1]); text != "" {
			out = append(out, "<"+tier[0]+">\n"+text+"\n</"+tier[0]+">")
		}
	}
	if before != "" {
		out = append(out, "The previous request stopped without a final answer. Its notice in the thread: “"+before+"” This turn is read-only.")
	}
	return out
}
