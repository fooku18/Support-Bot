package run

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/llm"
	"lumi/internal/redact"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	loadSkill    = "load_skill"
	skillChanged = "This skill was changed or taken away after you loaded it, so its text does not count any more. If <available_skills> still lists it, load it again before you go on with it."
)

var (
	markup   = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	skillEnd = regexp.MustCompile(`(?i)<(/skill)`)
)

func availableSkills(skills []settings.Skill) string {
	lines := []string{"<available_skills>", "Call load_skill with a skill's slug when a task matches its description."}
	for _, k := range skills {
		lines = append(lines, "- "+k.Slug+": "+markup.Replace(k.Description))
	}
	return strings.Join(append(lines, "</available_skills>"), "\n")
}

func loaded(k settings.Skill) string {
	return fmt.Sprintf("<skill slug=%q>\n%s\n</skill>", k.Slug, skillEnd.ReplaceAllString(k.Instructions, "&lt;$1"))
}

func skillLoader(skills []settings.Skill) tool.Tool {
	return tool.New(tool.Spec{
		Name:        loadSkill,
		Description: "Load the full instructions for an available channel skill listed in <available_skills> when a task matches its description.",
		Input:       schema.Object(schema.Need("slug", schema.String("The exact slug of the skill listed in <available_skills>.").Between(1, 64))),
		Always:      true,
	}, func(_ context.Context, _ tool.Request, in struct{ Slug string }) (tool.Result, error) {
		var slugs []string
		for _, k := range skills {
			if k.Slug == strings.ToLower(strings.TrimSpace(in.Slug)) {
				return tool.Result{Text: loaded(k)}, nil
			}
			slugs = append(slugs, k.Slug)
		}
		return tool.Result{Text: "Requested skill is not available in this channel. Available skills: " + strings.Join(slugs, ", ") + ".", Error: true}, nil
	})
}

func withCurrentSkills(messages []llm.Message, skills []settings.Skill) []llm.Message {
	current := map[string]bool{}
	for _, k := range skills {
		current[redact.Text(loaded(k))] = true
	}
	for i, m := range messages {
		copied := false
		for at, b := range m.Blocks {
			if b.Kind != llm.Result || b.Name != loadSkill || b.Error || current[b.Text] {
				continue
			}
			if !copied {
				messages[i].Blocks, copied = slices.Clone(m.Blocks), true
			}
			messages[i].Blocks[at].Text, messages[i].Blocks[at].Error = skillChanged, true
		}
	}
	return messages
}
