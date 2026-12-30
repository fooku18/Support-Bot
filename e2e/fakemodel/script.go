package fakemodel

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type directive struct{ name, argument string }

var directivePattern = regexp.MustCompile(`\bSTUB_(REPLY|RECALL|ASK|STEPS|HOLD|LONG|MODEL|SYSTEM|SILENT|LENGTH|AGAIN|TOOL|WAIT|FAIL|REFUSE)\b[ \t]*(.*)$`)

const sentBack = "This answer was not posted"

var note = regexp.MustCompile(`^(<system-reminder|` + sentBack + `|Your last response hit the per-response output limit|This is the last step of this run)`)

func requestPart(text string) string {
	for _, marker := range []string{threadContext, forkContext} {
		if i := strings.Index(text, marker); i >= 0 {
			text = text[:i]
		}
	}
	return text
}

func forked(text string) string {
	i := strings.Index(text, forkContext)
	if i < 0 {
		return ""
	}
	text = text[i+2:]
	if j := strings.Index(text, threadContext); j >= 0 {
		text = text[:j]
	}
	return text
}

func parse(text string) []directive {
	var out []directive
	for line := range strings.Lines(requestPart(text)) {
		if m := directivePattern.FindStringSubmatch(strings.TrimRight(line, "\r\n")); m != nil {
			out = append(out, directive{m[1], strings.TrimSpace(m[2])})
		}
	}
	return out
}

func LongText(characters int) string {
	end := fmt.Sprintf("STUB_LONG_END %d", characters)
	var lines []string
	length := 0
	for n := 1; ; n++ {
		line := fmt.Sprintf("Line %05d of the long stub answer.", n)
		if length+len(line)+1+len(end) > characters {
			break
		}
		lines = append(lines, line)
		length += len(line) + 1
	}
	body := strings.Join(lines, "\n")
	return body + strings.Repeat(".", max(0, characters-len(body)-1-len(end))) + "\n" + end
}

func (m *Model) respond(req Request) *Reply {
	at, own := -1, -1
	for i := len(req.Messages) - 1; i >= 0 && at < 0; i-- {
		if req.Messages[i].Role != "user" {
			continue
		}
		for j, b := range req.Blocks(i) {
			if b.Type != "text" || note.MatchString(b.Text) {
				continue
			}
			if at < 0 || strings.Contains(b.Text, "STUB_") {
				at, own = i, j
			}
		}
	}
	if at < 0 {
		return Text("STUB_OK " + digest(string(req.Raw)))
	}
	block := req.Blocks(at)[own]
	directives := parse(block.Text)
	if len(directives) == 0 {
		return Text("STUB_OK " + digest(string(req.Raw)))
	}
	var corpus []string
	for i := range req.Messages {
		for j, b := range req.Blocks(i) {
			if i != at || j != own {
				corpus = append(corpus, blockText(b))
			}
		}
	}
	corpus = append(corpus, forked(block.Text))
	calls := map[string][]string{}
	results := map[string]string{}
	for i := at + 1; i < len(req.Messages); i++ {
		for _, b := range req.Blocks(i) {
			switch b.Type {
			case "tool_use":
				calls[b.Name] = append(calls[b.Name], b.ID)
			case "tool_result":
				results[b.ToolUseID] = blockText(b)
			}
		}
	}
	result := func(name string) (string, bool) {
		for _, id := range slices.Backward(calls[name]) {
			if r, ok := results[id]; ok {
				return r, true
			}
		}
		return "", false
	}
	var hold time.Duration
	var lines []string
	stop, silent := "end_turn", false
	gate := ""
	for _, d := range directives {
		switch d.name {
		case "WAIT":
			name, calls, _ := strings.Cut(d.argument, " ")
			if before, _ := strconv.Atoi(calls); before == len(results) {
				gate = name
			}
		case "FAIL":
			status, times, _ := strings.Cut(d.argument, " ")
			code, _ := strconv.Atoi(status)
			most, err := strconv.Atoi(times)
			if m.failures(block.Text) < most || err != nil {
				return &Reply{Status: code, Gate: gate}
			}
		case "REFUSE":
			return &Reply{Content: []Block{{Type: "text", Text: "STUB_REFUSED_PAYLOAD"}}, StopReason: "refusal", Gate: gate}
		case "HOLD":
			seconds, err := strconv.ParseFloat(d.argument, 64)
			if err != nil {
				return Text("STUB_ERROR STUB_HOLD needs seconds")
			}
			hold += time.Duration(min(120, seconds) * float64(time.Second))
			lines = append(lines, "STUB_HELD "+d.argument)
		}
	}
	call := func(name string, input any) *Reply {
		if !req.HasTool(name) {
			if req.HasTool("search_tools") && len(calls["search_tools"]) == 0 {
				name, input = "search_tools", map[string]string{"query": name}
			} else {
				return Text("STUB_ERROR no tool " + name)
			}
		}
		r := Tool(name, input)
		r.Hold, r.Gate = hold, gate
		return r
	}
	matches := func(pattern, text string) string {
		re, err := regexp.Compile(pattern)
		if err != nil {
			return "STUB_ERROR invalid pattern"
		}
		var seen []string
		for _, s := range re.FindAllString(text, -1) {
			if !slices.Contains(seen, s) && len(seen) < 20 {
				seen = append(seen, s)
			}
		}
		return strings.Join(seen, "; ")
	}
	for _, d := range directives {
		switch d.name {
		case "REPLY":
			lines = append(lines, d.argument)
		case "LONG":
			n, err := strconv.Atoi(d.argument)
			if err != nil {
				return Text("STUB_ERROR STUB_LONG needs characters")
			}
			lines = append(lines, LongText(n))
		case "MODEL":
			lines = append(lines, "STUB_MODEL "+req.Model)
		case "RECALL", "SYSTEM":
			text := strings.Join(corpus, "\n")
			if d.name == "SYSTEM" {
				text = req.SystemText()
			}
			if found := matches(d.argument, text); found != "" {
				lines = append(lines, "STUB_"+d.name+" "+found)
			} else {
				lines = append(lines, "STUB_NONE")
			}
		case "ASK":
			answer, ok := result("ask_user")
			if !ok {
				return call("ask_user", map[string]string{"question": d.argument})
			}
			lines = append(lines, "STUB_ASK_RESULT "+strings.Join(strings.Fields(answer), " "))
		case "STEPS":
			if _, ok := result("update_steps"); ok {
				continue
			}
			var steps []map[string]string
			for i, title := range strings.Split(d.argument, "|") {
				status := "pending"
				if i == 0 {
					status = "in_progress"
				}
				steps = append(steps, map[string]string{"title": strings.TrimSpace(title), "status": status})
			}
			return call("update_steps", map[string]any{"steps": steps})
		case "TOOL":
			name, input, _ := strings.Cut(d.argument, " ")
			answer, ok := result(name)
			if !ok {
				return call(name, json.RawMessage(input))
			}
			lines = append(lines, "STUB_TOOL_RESULT "+answer)
		case "LENGTH":
			return &Reply{Content: []Block{{Type: "text", Text: "STUB_TRUNCATED_PAYLOAD"}}, StopReason: "max_tokens", Hold: hold, Gate: gate}
		case "SILENT":
			silent = true
		}
	}
	if silent {
		return &Reply{StopReason: stop, Hold: hold, Gate: gate}
	}
	if last := req.Blocks(len(req.Messages) - 1); strings.HasPrefix(last[len(last)-1].Text, sentBack) {
		for _, d := range directives {
			if d.name == "AGAIN" {
				lines = []string{d.argument}
			}
		}
	}
	r := Text(strings.Join(lines, "\n"))
	r.Hold, r.Gate = hold, gate
	return r
}
