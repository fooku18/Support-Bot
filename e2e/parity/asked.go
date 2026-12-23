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
	tools := ""
	for _, r := range all {
		if !w.mine(r) {
			continue
		}
		w.line("request %d to %s%s:", len(before)+1, r.Model, effort(r))
		if w.play.Prompts && len(before) == 0 {
			w.everything(r)
		}
		for _, part := range extra.FindAllString(r.SystemText(), -1) {
			w.indented(1, "special instructions:")
			w.indented(2, part)
		}
		if now := toolNames(r); now != tools {
			w.indented(1, "tools: "+now)
			tools = now
		}
		said := make([]string, len(r.Messages))
		for i := range r.Messages {
			said[i] = r.Messages[i].Role + ":\n" + spoken(r.Blocks(i))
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
			w.indented(1, fmt.Sprintf("the first %d messages of request %d, then", same, of))
		}
		for _, text := range said[same:] {
			head, rest, _ := strings.Cut(text, "\n")
			w.indented(1, head)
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

func (w *writer) everything(r fakemodel.Request) {
	w.indented(1, "instructions:")
	w.indented(2, r.SystemText())
	w.indented(1, "descriptions of the tools:")
	var raw struct{ Tools []map[string]any }
	json.Unmarshal(r.Raw, &raw)
	slices.SortFunc(raw.Tools, func(a, b map[string]any) int { return strings.Compare(a["name"].(string), b["name"].(string)) })
	for _, t := range raw.Tools {
		delete(t, "cache_control")
		w.indented(2, compact(limited(t)))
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
							v[key] = n
						}
					}
				}
				if v["description"] == "" {
					delete(v, "description")
				}
			}
		}
		if v["minLength"] == 0.0 {
			delete(v, "minLength")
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

func spoken(blocks []fakemodel.Block) string {
	var out []string
	for _, b := range blocks {
		switch b.Type {
		case "text":
			out = append(out, b.Text)
		case "tool_use":
			out = append(out, "[calls "+b.Name+" "+string(b.Input)+"]")
		case "tool_result":
			out = append(out, "[gets "+result(b.Content)+"]")
		case "thinking", "redacted_thinking":
		case "document", "image":
			out = append(out, "["+b.Type+" "+source(b.Source)+"]")
		default:
			out = append(out, "["+b.Type+"]")
		}
	}
	return strings.Join(out, "\n")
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
	return spoken(parts)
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
