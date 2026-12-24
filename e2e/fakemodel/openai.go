package fakemodel

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
)

func (m *Model) OpenAI() http.Handler {
	shape := wire{read: readOpenAI, check: func(req Request) string { return openAIProblem(req.Raw) }, refuse: refuseOpenAI, send: sendOpenAI}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+Key {
			refuseOpenAI(w, 401, "invalid_api_key", "synthetic stub key required")
			return
		}
		m.serve(w, r, shape)
	})
}

func refuseOpenAI(w http.ResponseWriter, status int, kind, text string) {
	answer(w, status, map[string]any{"error": map[string]any{"message": text, "type": "invalid_request_error", "param": nil, "code": kind}})
}

type openAIItem struct {
	Type      string          `json:"type"`
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	CallID    string          `json:"call_id"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	Output    string          `json:"output"`
	Encrypted string          `json:"encrypted_content"`
	ID        string          `json:"id"`
}

type openAIBody struct {
	Model string       `json:"model"`
	Input []openAIItem `json:"input"`
	Tools []ToolName   `json:"tools"`
	Store *bool        `json:"store"`
	Max   int          `json:"max_output_tokens"`
}

func readOpenAI(r *http.Request, body []byte) (Request, string) {
	var in openAIBody
	if !strings.HasSuffix(r.URL.Path, "/v1/responses") || json.Unmarshal(body, &in) != nil || len(in.Input) == 0 {
		return Request{}, "a Responses request is expected"
	}
	if in.Store == nil || *in.Store {
		return Request{}, "the conversation must not be stored at the provider"
	}
	out := Request{Model: in.Model, Tools: in.Tools, Stream: true}
	add := func(role string, b ...map[string]any) {
		var known []map[string]any
		if n := len(out.Messages); n > 0 && out.Messages[n-1].Role == role {
			json.Unmarshal(out.Messages[n-1].Content, &known)
			out.Messages = out.Messages[:n-1]
		}
		raw, _ := json.Marshal(append(known, b...))
		out.Messages = append(out.Messages, Message{Role: role, Content: raw})
	}
	for i, item := range in.Input {
		switch {
		case item.Type == "reasoning":
			add("assistant", map[string]any{"type": "thinking", "signature": item.Encrypted})
		case item.Type == "function_call":
			add("assistant", map[string]any{"type": "tool_use", "id": item.CallID, "name": item.Name, "input": json.RawMessage(item.Arguments)})
		case item.Type == "function_call_output":
			add("user", map[string]any{"type": "tool_result", "tool_use_id": item.CallID, "content": item.Output})
		case item.Type == "web_search_call":
			add("assistant", map[string]any{"type": "server_tool_use", "id": item.ID, "name": "web_search"})
		case item.Role == "developer" && i == 0:
			out.System = plainParts(item.Content)
		case item.Role == "user" || item.Role == "assistant":
			var parts []map[string]any
			json.Unmarshal(plainParts(item.Content), &parts)
			add(item.Role, parts...)
		default:
			return out, "input: an item has an unknown type or role: " + item.Type + item.Role
		}
	}
	return out, ""
}

func plainParts(raw json.RawMessage) json.RawMessage {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		out, _ := json.Marshal([]map[string]string{{"type": "text", "text": text}})
		return out
	}
	var parts []struct {
		Type string
		Text string
		URL  string `json:"image_url"`
		File string `json:"file_data"`
	}
	json.Unmarshal(raw, &parts)
	var out []map[string]any
	for _, p := range parts {
		if p.URL+p.File == "" {
			out = append(out, map[string]any{"type": "text", "text": p.Text})
			continue
		}
		head, data, _ := strings.Cut(p.URL+p.File, ";base64,")
		kind := map[bool]string{true: "image", false: "document"}[p.URL != ""]
		out = append(out, map[string]any{"type": kind, "source": map[string]string{"type": "base64", "media_type": strings.TrimPrefix(head, "data:"), "data": data}})
	}
	encoded, _ := json.Marshal(out)
	return encoded
}

func openAIProblem(raw []byte) string {
	if text := looseShape(raw, "text", "format"); text != "" {
		return text
	}
	var in openAIBody
	json.Unmarshal(raw, &in)
	open := map[string]bool{}
	for i, item := range in.Input {
		switch item.Type {
		case "reasoning":
			if !strings.HasPrefix(item.Encrypted, "gAAAA") {
				return "input: the encrypted content could not be verified"
			}
			next := ""
			if i+1 < len(in.Input) {
				next = in.Input[i+1].Type
			}
			if next != "message" && next != "function_call" && next != "web_search_call" && next != "reasoning" {
				return "Item '" + item.ID + "' of type 'reasoning' was provided without its required following item."
			}
		case "function_call":
			open[item.CallID] = true
			if !json.Valid([]byte(item.Arguments)) {
				return "function_call: the arguments are no JSON"
			}
		case "function_call_output":
			if !open[item.CallID] {
				return "No tool call found for function call output with call_id " + item.CallID
			}
			delete(open, item.CallID)
		}
	}
	for id := range open {
		return "No tool output found for function call " + id
	}
	return ""
}

func sendOpenAI(w http.ResponseWriter, req Request, reply *Reply, size int) {
	w.Header().Set("Content-Type", "text/event-stream")
	event(w, "response.created", map[string]any{"type": "response.created", "sequence_number": 0, "response": map[string]any{"id": "resp_stub", "status": "in_progress"}})
	var items []map[string]any
	for _, b := range reply.Content {
		id := unique(b.Text + b.Name)
		switch b.Type {
		case "thinking":
			items = append(items, map[string]any{"type": "reasoning", "id": "rs_" + id, "summary": []any{}, "encrypted_content": "gAAAA" + base64.StdEncoding.EncodeToString([]byte(id))})
		case "tool_use":
			items = append(items, map[string]any{"type": "function_call", "id": "fc_" + id, "call_id": "call_" + id, "name": b.Name, "arguments": string(b.Input), "status": "completed"})
		case "search":
			sources := make([]map[string]string, 0, len(b.Pages))
			for _, page := range b.Pages {
				sources = append(sources, map[string]string{"type": "url", "url": page.URL})
			}
			status := "completed"
			if b.Fails {
				status = "failed"
			}
			items = append(items, map[string]any{"type": "web_search_call", "id": "ws_" + id, "status": status, "action": map[string]any{"type": "search", "query": b.Text, "sources": sources}})
		default:
			cited := []map[string]any{}
			for _, page := range b.Cites {
				cited = append(cited, map[string]any{"type": "url_citation", "url": page.URL, "title": page.Title, "start_index": 0, "end_index": len([]rune(b.Text))})
			}
			items = append(items, map[string]any{"type": "message", "id": "msg_" + id, "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": b.Text, "annotations": cited, "logprobs": []any{}}}})
		}
	}
	for i, item := range items {
		event(w, "response.output_item.added", map[string]any{"type": "response.output_item.added", "output_index": i, "item": map[string]any{"type": item["type"], "id": item["id"], "status": "in_progress"}})
		if reply.Cut {
			return
		}
		event(w, "response.output_item.done", map[string]any{"type": "response.output_item.done", "output_index": i, "item": item})
	}
	kind, details := "response.completed", any(nil)
	if reply.StopReason == "max_tokens" {
		kind, details = "response.incomplete", map[string]string{"reason": "max_output_tokens"}
	}
	event(w, kind, map[string]any{"type": kind, "response": map[string]any{
		"id": "resp_stub", "status": strings.TrimPrefix(kind, "response."), "model": req.Model, "output": items, "incomplete_details": details, "error": nil,
		"usage": map[string]any{"input_tokens": tokens(size), "input_tokens_details": map[string]int{"cached_tokens": 0}, "output_tokens": written(reply), "output_tokens_details": map[string]int{"reasoning_tokens": 0}, "total_tokens": tokens(size) + written(reply)},
	}})
}
