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
	MaxSteps, Seconds  int
	Work               string
	Name, Instructions string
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

func (j *job) instructions() []string {
	role, work := "role", "reading"
	if j.stage.Coding {
		role, work = "role-coding", "reading and your work in the sandbox"
	}
	limits := j.stage.Limits
	out := []string{fill(promptValues{MaxSteps: limits.Steps, Seconds: int(limits.Work / time.Second), Work: work},
		role, "boundaries", "decide", "investigate", "ask", "owners", "reply")}
	for _, tier := range [][2]string{{"workspace_instructions", j.channel.WorkspaceInstructions}, {"channel_instructions", j.channel.Instructions}, {"available_skills", skillList(j.skills)}, {"channel_memory", j.memory}} {
		if text := strings.TrimSpace(tier[1]); text != "" {
			out = append(out, "<"+tier[0]+">\n"+text+"\n</"+tier[0]+">")
		}
	}
	if j.before != "" {
		out = append(out, "The previous request stopped without a final answer. Its notice in the thread: “"+j.before+"” This turn is read-only.")
	}
	if j.Kind == Alert {
		out = append(out, fill(promptValues{}, Alert))
	}
	if j.InChannel() {
		out = append(out, fill(promptValues{Name: j.OriginName, Instructions: j.Instructions}, j.Kind))
	}
	return out
}
