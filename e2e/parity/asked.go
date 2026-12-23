package parity

import (
	"cmp"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
)

func (w *writer) mine(r fakemodel.Request) bool {
	return strings.Contains(r.AllText(), "#"+w.play.Name+".") || strings.Contains(r.SystemText(), "["+w.play.Name+"]")
}

func (w *writer) model(all []fakemodel.Request) {
	var before [][]string
	tools, described := "", map[string]bool{}
	for _, r := range all {
		if !w.mine(r) {
			continue
		}
		w.line("request to %s%s:", r.Model, effort(r))
		if w.play.Prompts {
			w.everything(r, len(before) == 0, described)
		}
		for _, part := range extra.FindAllString(r.SystemText(), -1) {
			w.indented(1, "special instructions:")
			w.indented(2, part)
		}
		if now := toolNames(r); now != tools {
			w.indented(1, "tools: "+now)
			tools = now
		}
		var said []string
		for i := range r.Messages {
			for _, b := range r.Blocks(i) {
				if text := spoken(b); text != "" {
					said = append(said, r.Messages[i].Role+":\n"+w.level(text))
				}
			}
		}
		same, of := 0, 0
		for i, earlier := range before {
			k := 0
			for k < len(earlier) && k < len(said) && earlier[k] == said[k] {
				k++
			}
			if k > 0 && k >= same {
				same, of = k, i+1
			}
		}
		if same > 0 {
			part, which := "the conversation", "before"
			if same < len(before[of-1]) {
				part = "the start of the conversation"
			}
			if back := len(before) - of; back > 0 {
				which = fmt.Sprintf("%d requests before", back+1)
			}
			w.indented(1, part+" "+which+", then")
		}
		role := ""
		for _, text := range said[same:] {
			head, rest, _ := strings.Cut(text, "\n")
			if head != role {
				w.indented(1, head)
				role = head
			}
			w.indented(2, rest)
		}
		before = append(before, said)
	}
}

func effort(r fakemodel.Request) string {
	var raw struct {
		Output struct {
			Effort string `json:"effort"`
		} `json:"output_config"`
	}
	json.Unmarshal(r.Raw, &raw)
	if raw.Output.Effort == "" {
		return ""
	}
	return " with the effort " + raw.Output.Effort
}

var extra = regexp.MustCompile(`(?s)<(?:workspace_instructions|channel_instructions|available_skills|channel_memory)>.*?</(?:workspace_instructions|channel_instructions|available_skills|channel_memory)>|The previous request stopped without[^\n]*|## (?:Scheduled|Webhook) run.*?</(?:schedule|webhook)_instructions>`)

func (w *writer) everything(r fakemodel.Request, first bool, described map[string]bool) {
	if first {
		w.indented(1, "instructions:")
		w.indented(2, r.SystemText())
	}
	var raw struct{ Tools []map[string]any }
	json.Unmarshal(r.Raw, &raw)
	slices.SortFunc(raw.Tools, func(a, b map[string]any) int { return strings.Compare(a["name"].(string), b["name"].(string)) })
	for _, t := range raw.Tools {
		if name := t["name"].(string); !described[name] {
			described[name] = true
			delete(t, "cache_control")
			w.indented(1, "the tool "+name+":")
			w.indented(2, compact(limited(t)))
		}
	}
}

var constraints = regexp.MustCompile(`\n?constraints: ([^\n]*)$`)

func limited(v any) any {
	switch v := v.(type) {
	case []any:
		for i := range v {
			v[i] = limited(v[i])
		}
	case map[string]any:
		delete(v, "$schema")
		if text, ok := v["description"].(string); ok {
			if found := constraints.FindStringSubmatch(text); found != nil {
				v["description"] = strings.TrimSuffix(text, found[0])
				for _, limit := range strings.Split(found[1], ", ") {
					for words, key := range map[string]string{"minimum length ": "minLength", "maximum length ": "maxLength", "minimum value ": "minimum", "maximum value ": "maximum"} {
						var n float64
						if number, is := strings.CutPrefix(limit, words); is {
							fmt.Sscan(number, &n)
							if v["type"] == "array" {
								key = strings.Replace(key, "Length", "Items", 1)
							}
							v[key] = n
						}
					}
				}
				if v["description"] == "" {
					delete(v, "description")
				}
			}
		}
		for k := range v {
			v[k] = limited(v[k])
		}
	}
	return v
}

func toolNames(r fakemodel.Request) string {
	var names []string
	for _, t := range r.Tools {
		names = append(names, t.Name)
	}
	for _, line := range strings.Split(r.SystemText(), "\n- `")[1:] {
		name, _, _ := strings.Cut(line, "`")
		names = append(names, "("+name+")")
	}
	slices.Sort(names)
	return strings.Join(names, " ")
}

func spoken(b fakemodel.Block) string {
	switch b.Type {
	case "text":
		return b.Text
	case "tool_use":
		var input any
		json.Unmarshal(b.Input, &input)
		return "[calls " + b.Name + " " + compact(input) + "]"
	case "tool_result":
		return "[gets " + result(b.Content) + "]"
	case "thinking", "redacted_thinking":
		return ""
	case "document", "image":
		return "[" + b.Type + " " + source(b.Source) + "]"
	}
	return "[" + b.Type + "]"
}

func source(s *fakemodel.Source) string {
	if s == nil {
		return ""
	}
	if s.Type == "text" {
		return s.MediaType + ": " + s.Data
	}
	return fmt.Sprintf("%s with %d characters", cmp.Or(s.MediaType, s.Type), len(s.Data))
}

func result(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var parts []fakemodel.Block
	json.Unmarshal(raw, &parts)
	out := make([]string, len(parts))
	for i, b := range parts {
		out[i] = spoken(b)
	}
	return strings.Join(out, "\n")
}

func (w *writer) decisions(all []fakemodel.Request) {
	journal := w.play.Slack.Journal(w.play.Channel)
	first := true
	for _, r := range all {
		text := r.AllText()
		_, newest, _ := strings.Cut(text, "Newest message, from Writer:\n")
		if !strings.Contains(text, "Channel: #"+w.play.Name+"\n") && !slices.ContainsFunc(journal, func(h fakeslack.Happening) bool {
			a, ok := h.Remark.(act)
			return ok && newest != "" && strings.HasPrefix(a.does, "says") && strings.HasPrefix(compact(a.text), compact(newest))
		}) {
			continue
		}
		w.line("decision by %s%s:", r.Model, effort(r))
		if w.play.Prompts && first {
			w.indented(1, "instructions:")
			w.indented(2, r.SystemText())
			first = false
		}
		w.indented(1, text)
	}
}
