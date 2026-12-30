package fakemodel

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
)

func (m *Model) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !keyed(r, Key) {
			claudeProblem(w, 401, "authentication_error", "synthetic stub key required")
			return
		}
		if r.URL.Path == "/v1/messages/count_tokens" {
			answer(w, 200, map[string]int{"input_tokens": tokens(int(r.ContentLength))})
			return
		}
		m.serve(w, r, m.claude("/v1/messages"))
	})
}

func (m *Model) claude(path string) wire {
	return wire{
		read: func(r *http.Request, body []byte) (Request, string) {
			var req Request
			if !strings.HasSuffix(r.URL.Path, path) || json.Unmarshal(body, &req) != nil || req.Messages == nil {
				return req, "messages request expected"
			}
			return req, ""
		},
		check: func(req Request) string {
			if text := invalid(req); text != "" {
				return text
			}
			return newPrefix(req).broken
		},
		refuse: claudeProblem,
		send:   m.sendClaude,
	}
}

func claudeProblem(w http.ResponseWriter, status int, kind, text string) {
	answer(w, status, map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": text}})
}

func invalid(req Request) string {
	if text := looseShape(req.Raw, "output_config", "format"); text != "" {
		return text
	}
	if text := misdeclared(req); text != "" {
		return text
	}
	open, searches := map[string]bool{}, map[string]bool{}
	for i, msg := range req.Messages {
		if i == 0 && msg.Role != "user" {
			return "messages: first message must use the user role"
		}
		results := map[string]bool{}
		for _, b := range blocks(msg.Content) {
			if b.Type == "tool_result" {
				if !open[b.ToolUseID] {
					return "tool_result without a preceding tool_use: " + b.ToolUseID
				}
				results[b.ToolUseID] = true
			}
			if b.Type == "text" && strings.TrimSpace(b.Text) == "" {
				return "messages: text content blocks must be non-empty"
			}
			switch {
			case b.Type == "server_tool_use":
				searches[b.ID] = true
			case b.Type == "web_search_tool_result" && !searches[b.ToolUseID]:
				return "unexpected tool_use_id found in web_search_tool_result blocks: " + b.ToolUseID
			case b.Type == "web_search_tool_result":
				delete(searches, b.ToolUseID)
			case msg.Role == "user" && b.Type != "tool_result" && len(searches) > 0:
				return "web_search tool use was found without a corresponding web_search_tool_result block"
			}
			if b.Type == "server_tool_use" && !req.HasTool(b.Name) {
				return "server_tool_use needs the tool " + b.Name + " in tools"
			}
		}
		if msg.Role == "user" {
			for id := range open {
				if !results[id] {
					return "tool_use ids were found without tool_result blocks immediately after: " + id
				}
			}
			open = map[string]bool{}
			continue
		}
		for _, b := range blocks(msg.Content) {
			if b.Type == "tool_use" {
				open[b.ID] = true
			}
		}
	}
	if last := len(req.Messages) - 1; last >= 0 && req.Messages[last].Role == "assistant" && len(open) == 0 && !slices.ContainsFunc(req.Blocks(last), func(b Block) bool { return b.Type == "server_tool_use" }) {
		return "This model does not support assistant message prefill. The conversation must end with a user message."
	}
	if len(open) > 0 {
		return "tool_use ids were found without tool_result blocks at the end"
	}
	return ""
}

var toolName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func misdeclared(req Request) string {
	declared, read := map[string]bool{}, 0
	var raw struct {
		Tools []struct {
			Name  string                     `json:"name"`
			Type  string                     `json:"type"`
			Input map[string]json.RawMessage `json:"input_schema"`
		} `json:"tools"`
	}
	json.Unmarshal(req.Raw, &raw)
	for i, t := range raw.Tools {
		if !toolName.MatchString(t.Name) {
			return fmt.Sprintf("tools.%d.custom.name: String should match pattern '%s'", i, toolName)
		}
		if t.Type != "" {
			continue
		}
		if string(t.Input["type"]) != `"object"` {
			return fmt.Sprintf("tools.%d.custom.input_schema.type: Input should be 'object'", i)
		}
		if t.Input["anyOf"] != nil || t.Input["oneOf"] != nil || t.Input["allOf"] != nil {
			return fmt.Sprintf("tools.%d.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level", i)
		}
	}
	for _, t := range req.Tools {
		if declared[t.Name] {
			return "tools: Tool names must be unique."
		}
		declared[t.Name] = true
		if !t.Deferred {
			read++
		}
	}
	if len(req.Tools) > 0 && read == 0 {
		return "At least one tool must have defer_loading=false. All tools cannot be deferred."
	}
	for i := range req.Messages {
		for _, b := range req.Blocks(i) {
			if b.Type != "tool_result" {
				continue
			}
			names := references(b)
			if len(names) > 0 && len(names) < len(blocks(b.Content)) {
				return "Tool definitions/code execution functions cannot be mixed with other content"
			}
			for _, name := range names {
				if !declared[name] {
					return "Tool reference '" + name + "' not found in available tools"
				}
			}
		}
	}
	return ""
}

func looseShape(raw json.RawMessage, path ...string) string {
	for _, name := range append(path, "schema") {
		var fields map[string]json.RawMessage
		json.Unmarshal(raw, &fields)
		raw = fields[name]
	}
	var shape any
	json.Unmarshal(raw, &shape)
	if !closed(shape) {
		return "schema: for 'object' type, 'additionalProperties' must be explicitly set to false"
	}
	return ""
}

func closed(shape any) bool {
	switch v := shape.(type) {
	case []any:
		return !slices.ContainsFunc(v, func(one any) bool { return !closed(one) })
	case map[string]any:
		if v["type"] == "object" && v["additionalProperties"] != false {
			return false
		}
		for _, one := range v {
			if !closed(one) {
				return false
			}
		}
	}
	return true
}

type prefix struct {
	hash     string
	previous string
	broken   string
	deferred map[string]map[string]any
}

type bond struct{ Before, Previous string }

const bound = "bound."

func newPrefix(req Request) *prefix {
	var system, tools any
	var raw struct{ Tools []map[string]any }
	json.Unmarshal(req.System, &system)
	json.Unmarshal(req.Raw, &raw)
	slices.SortFunc(raw.Tools, func(a, b map[string]any) int { return strings.Compare(a["name"].(string), b["name"].(string)) })
	deferred := map[string]map[string]any{}
	raw.Tools = slices.DeleteFunc(raw.Tools, func(t map[string]any) bool {
		if t["defer_loading"] == true {
			deferred[t["name"].(string)] = t
		}
		return t["defer_loading"] == true
	})
	tools = raw.Tools
	p := &prefix{hash: digest(content(system) + content(tools)), deferred: deferred}
	for _, msg := range req.Messages {
		var list []map[string]any
		if json.Unmarshal(msg.Content, &list) != nil {
			list = []map[string]any{{"type": "text", "text": string(msg.Content)}}
		}
		for _, b := range list {
			signature, _ := b["signature"].(string)
			if b["type"] != "thinking" {
				p.add(msg.Role, b)
				continue
			}
			if token, ok := strings.CutPrefix(signature, bound); ok {
				var made bond
				data, _ := base64.StdEncoding.DecodeString(token)
				json.Unmarshal(data, &made)
				if made.Before != p.hash || (p.previous != "" && p.previous != made.Previous) {
					p.broken = "messages: a thinking block is bound to a different conversation"
				}
			}
			p.previous = digest(signature)
		}
	}
	return p
}

func content(v any) string {
	switch v := v.(type) {
	case []any:
		for _, one := range v {
			content(one)
		}
	case []map[string]any:
		for _, one := range v {
			content(one)
		}
	case map[string]any:
		delete(v, "cache_control")
	}
	raw, _ := json.Marshal(v)
	return string(raw)
}

func (p *prefix) add(role string, block map[string]any) {
	p.hash = digest(p.hash + role + content(block))
	parts, _ := block["content"].([]any)
	for _, part := range parts {
		if one, _ := part.(map[string]any); one["type"] == "tool_reference" {
			name, _ := one["tool_name"].(string)
			p.hash = digest(p.hash + content(p.deferred[name]))
		}
	}
}

func (p *prefix) sign(previous string) string {
	raw, _ := json.Marshal(bond{p.hash, digest(previous)})
	return bound + base64.StdEncoding.EncodeToString(raw)
}

func claudeBlocks(req Request, reply *Reply) []map[string]any {
	p, previous := newPrefix(req), ""
	for i := range req.Messages {
		for _, b := range req.Blocks(i) {
			if b.Type == "thinking" {
				previous = b.Signature
			}
		}
	}
	var out []map[string]any
	add := func(b map[string]any) {
		raw, _ := json.Marshal(b)
		var plain map[string]any
		json.Unmarshal(raw, &plain)
		p.add("assistant", plain)
		out = append(out, b)
	}
	for _, b := range reply.Content {
		switch b.Type {
		case "thinking":
			signature := b.Signature
			if signature == "" {
				signature = p.sign(previous)
			}
			previous = signature
			out = append(out, map[string]any{"type": "thinking", "thinking": b.Thinking, "signature": signature})
		case "tool_use":
			add(map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": b.Input})
		case "search", "search_call", "search_result":
			id := cmp.Or(b.ID, b.ToolUseID)
			if id == "" {
				id = "srvtoolu_" + unique(b.Text)
			}
			if b.Type != "search_result" {
				add(map[string]any{"type": "server_tool_use", "id": id, "name": "web_search", "input": map[string]string{"query": b.Text}})
			}
			if b.Type != "search_call" {
				pages := make([]map[string]any, 0, len(b.Pages))
				for _, page := range b.Pages {
					age := any(nil)
					if page.Age != "" {
						age = page.Age
					}
					pages = append(pages, map[string]any{"type": "web_search_result", "url": page.URL, "title": page.Title, "encrypted_content": digest(page.URL), "page_age": age})
				}
				found := any(pages)
				if b.Fails {
					found = map[string]string{"type": "web_search_tool_result_error", "error_code": "unavailable"}
				}
				add(map[string]any{"type": "web_search_tool_result", "tool_use_id": id, "content": found})
			}
		default:
			text := map[string]any{"type": "text", "text": b.Text}
			if len(b.Cites) > 0 {
				var cites []map[string]any
				for _, page := range b.Cites {
					cites = append(cites, map[string]any{"type": "web_search_result_location", "url": page.URL, "title": page.Title, "encrypted_index": digest(page.URL), "cited_text": cmp.Or(page.Passage, "cited")})
				}
				text["citations"] = cites
			}
			add(text)
		}
	}
	return out
}

func overdue(reply *Reply) int {
	n := slices.IndexFunc(reply.Content, func(b Block) bool { return b.Type != "search_result" })
	if n < 0 {
		return len(reply.Content)
	}
	return n
}

func (m *Model) sendClaude(w http.ResponseWriter, req Request, reply *Reply, size int) {
	content := claudeBlocks(req, reply)
	usage := map[string]any{"input_tokens": tokens(size), "output_tokens": written(reply), "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
	searches := 0
	for _, b := range reply.Content {
		if b.Type == "search" || b.Type == "search_result" {
			searches++
		}
	}
	if searches > 0 {
		usage["server_tool_use"] = map[string]int{"web_search_requests": searches}
	}
	message := map[string]any{"id": "msg_stub_" + unique(string(req.Raw)), "type": "message", "role": "assistant", "model": req.Model, "content": content, "stop_reason": reply.StopReason, "stop_sequence": nil, "usage": usage}
	if !req.Stream {
		answer(w, 200, message)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	send := func(kind string, fields map[string]any) {
		fields["type"] = kind
		event(w, kind, fields)
	}
	early := overdue(reply)
	message["content"], message["stop_reason"], message["usage"] = append([]map[string]any{}, content[:early]...), nil, map[string]any{"input_tokens": usage["input_tokens"], "output_tokens": 0}
	send("message_start", map[string]any{"message": message})
	for i := early; i < len(content); i++ {
		b := content[i]
		start, deltas := map[string]any{}, []map[string]any{}
		for k, v := range b {
			start[k] = v
		}
		switch b["type"] {
		case "thinking":
			start["thinking"], start["signature"] = "", ""
			deltas = append(deltas, map[string]any{"type": "thinking_delta", "thinking": b["thinking"]}, map[string]any{"type": "signature_delta", "signature": b["signature"]})
		case "tool_use", "server_tool_use":
			start["input"] = map[string]any{}
			raw, _ := json.Marshal(b["input"])
			deltas = append(deltas, map[string]any{"type": "input_json_delta", "partial_json": ""}, map[string]any{"type": "input_json_delta", "partial_json": string(raw)})
		case "text":
			start["text"] = ""
			delete(start, "citations")
			if cites, ok := b["citations"].([]map[string]any); ok {
				start["citations"] = []any{}
				for _, c := range cites {
					deltas = append(deltas, map[string]any{"type": "citations_delta", "citation": c})
				}
			}
			deltas = append(deltas, map[string]any{"type": "text_delta", "text": b["text"]})
		}
		send("content_block_start", map[string]any{"index": i, "content_block": start})
		send("ping", map[string]any{})
		for _, d := range deltas {
			send("content_block_delta", map[string]any{"index": i, "delta": d})
		}
		if reply.Cut {
			return
		}
		send("content_block_stop", map[string]any{"index": i})
	}
	send("message_delta", map[string]any{"delta": map[string]any{"stop_reason": reply.StopReason, "stop_sequence": nil}, "usage": usage})
	send("message_stop", map[string]any{})
}
