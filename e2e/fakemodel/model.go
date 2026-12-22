package fakemodel

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const Key = "stub-key-2"

const (
	threadContext = "\n\nThe request was made in a Slack thread. Below are "
	forkContext   = "\n\nThe request continues an earlier Slack thread. Below are "
)

type Block struct {
	Type      string          `json:"type"`
	Text      string          `json:"text,omitempty"`
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	ToolUseID string          `json:"tool_use_id,omitempty"`
	Content   json.RawMessage `json:"content,omitempty"`
	Source    *Source         `json:"source,omitempty"`
	Thinking  string          `json:"thinking,omitempty"`
	Signature string          `json:"signature,omitempty"`
}

type Source struct {
	Type      string          `json:"type"`
	MediaType string          `json:"media_type"`
	Data      string          `json:"data"`
	Content   json.RawMessage `json:"content"`
}

type Message struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type Request struct {
	Model    string          `json:"model"`
	System   json.RawMessage `json:"system"`
	Messages []Message       `json:"messages"`
	Tools    []struct {
		Name string `json:"name"`
		Type string `json:"type"`
	} `json:"tools"`
	Stream bool            `json:"stream"`
	Raw    json.RawMessage `json:"-"`
	At     time.Time       `json:"-"`
}

type Reply struct {
	Content    []Block
	StopReason string
	Hold       time.Duration
	Status     int
	RetryAfter int
}

type Script func(Request) *Reply

type Model struct {
	mu        sync.Mutex
	holdScale float64
	script    Script
	requests  []Request
}

func New(holdScale float64) *Model { return &Model{holdScale: holdScale} }

func (m *Model) SetScript(s Script) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.script = s
}

func (m *Model) Requests() []Request {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.requests)
}

func Text(text string) *Reply {
	return &Reply{Content: []Block{{Type: "text", Text: text}}, StopReason: "end_turn"}
}

func Tool(name string, input any) *Reply {
	raw, err := json.Marshal(input)
	if err != nil {
		panic(err)
	}
	return &Reply{Content: []Block{{Type: "tool_use", ID: "toolu_stub_" + digest(name+string(raw)+strconv.FormatInt(time.Now().UnixNano(), 10)), Name: name, Input: raw}}, StopReason: "tool_use"}
}

func (m *Model) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != Key {
			problem(w, 401, "authentication_error", "synthetic stub key required", 0)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
		if err != nil {
			return
		}
		if r.URL.Path == "/v1/messages/count_tokens" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]int{"input_tokens": tokens(len(body))})
			return
		}
		var req Request
		if r.URL.Path != "/v1/messages" || json.Unmarshal(body, &req) != nil || req.Messages == nil {
			problem(w, 400, "invalid_request_error", "messages request expected", 0)
			return
		}
		if text := invalid(req); text != "" {
			problem(w, 400, "invalid_request_error", text, 0)
			return
		}
		req.Raw, req.At = body, time.Now()
		m.mu.Lock()
		m.requests = append(m.requests, req)
		script := m.script
		m.mu.Unlock()
		var reply *Reply
		if script != nil {
			reply = script(req)
		}
		if reply == nil {
			reply = m.respond(req)
		}
		if reply.Hold > 0 && !sleep(r.Context(), reply.Hold) {
			return
		}
		if reply.Status != 0 {
			problem(w, reply.Status, "overloaded_error", "synthetic failure", reply.RetryAfter)
			return
		}
		send(w, req, reply, len(body))
	})
}

func sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func problem(w http.ResponseWriter, status int, kind, text string, retryAfter int) {
	w.Header().Set("Content-Type", "application/json")
	if retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	}
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": text}})
}

func invalid(req Request) string {
	open := map[string]bool{}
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
	if len(open) > 0 {
		return "tool_use ids were found without tool_result blocks at the end"
	}
	return ""
}

func send(w http.ResponseWriter, req Request, reply *Reply, size int) {
	output := 0
	for _, b := range reply.Content {
		output += len(b.Text) + len(b.Input)
	}
	usage := map[string]int{"input_tokens": tokens(size), "output_tokens": tokens(output)}
	id := "msg_stub_" + digest(string(req.Raw)+strconv.FormatInt(time.Now().UnixNano(), 10))
	content := make([]map[string]any, 0, len(reply.Content))
	for _, b := range reply.Content {
		if b.Type == "tool_use" {
			content = append(content, map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": b.Input})
		} else {
			content = append(content, map[string]any{"type": "text", "text": b.Text})
		}
	}
	if !req.Stream {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"id": id, "type": "message", "role": "assistant", "model": req.Model, "content": content, "stop_reason": reply.StopReason, "stop_sequence": nil, "usage": usage})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	event := func(kind string, fields map[string]any) {
		fields["type"] = kind
		data, _ := json.Marshal(fields)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, data)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}
	event("message_start", map[string]any{"message": map[string]any{"id": id, "type": "message", "role": "assistant", "model": req.Model, "content": []any{}, "stop_reason": nil, "stop_sequence": nil, "usage": map[string]int{"input_tokens": usage["input_tokens"], "output_tokens": 0}}})
	for i, b := range reply.Content {
		if b.Type == "thinking" {
			event("content_block_start", map[string]any{"index": i, "content_block": map[string]any{"type": "thinking", "thinking": "", "signature": ""}})
			event("content_block_delta", map[string]any{"index": i, "delta": map[string]any{"type": "thinking_delta", "thinking": b.Thinking}})
			event("content_block_delta", map[string]any{"index": i, "delta": map[string]any{"type": "signature_delta", "signature": b.Signature}})
		} else if b.Type == "tool_use" {
			event("content_block_start", map[string]any{"index": i, "content_block": map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": map[string]any{}}})
			event("content_block_delta", map[string]any{"index": i, "delta": map[string]any{"type": "input_json_delta", "partial_json": string(b.Input)}})
		} else {
			event("content_block_start", map[string]any{"index": i, "content_block": map[string]any{"type": "text", "text": ""}})
			event("content_block_delta", map[string]any{"index": i, "delta": map[string]any{"type": "text_delta", "text": b.Text}})
		}
		event("content_block_stop", map[string]any{"index": i})
	}
	event("message_delta", map[string]any{"delta": map[string]any{"stop_reason": reply.StopReason, "stop_sequence": nil}, "usage": map[string]int{"output_tokens": usage["output_tokens"]}})
	event("message_stop", map[string]any{})
}

func tokens(n int) int { return max(1, (n+3)/4) }

func digest(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])[:12]
}

func blocks(raw json.RawMessage) []Block {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return []Block{{Type: "text", Text: text}}
	}
	var out []Block
	json.Unmarshal(raw, &out)
	return out
}

func (r Request) Blocks(i int) []Block { return blocks(r.Messages[i].Content) }

func (r Request) SystemText() string {
	var parts []string
	for _, b := range blocks(r.System) {
		parts = append(parts, blockText(b))
	}
	return strings.Join(parts, "\n")
}

func (r Request) HasTool(name string) bool {
	for _, t := range r.Tools {
		if t.Name == name {
			return true
		}
	}
	return false
}

func (r Request) AllText() string {
	var parts []string
	for i := range r.Messages {
		for _, b := range r.Blocks(i) {
			parts = append(parts, blockText(b))
		}
	}
	return strings.Join(parts, "\n")
}

func blockText(b Block) string {
	switch b.Type {
	case "text":
		return b.Text
	case "tool_use":
		return string(b.Input)
	case "tool_result":
		var parts []string
		for _, c := range blocks(b.Content) {
			parts = append(parts, blockText(c))
		}
		return strings.Join(parts, "\n")
	case "document":
		if b.Source == nil {
			return ""
		}
		switch b.Source.Type {
		case "text":
			return b.Source.Data
		case "base64":
			if b.Source.MediaType == "text/plain" {
				data, _ := base64.StdEncoding.DecodeString(b.Source.Data)
				return string(data)
			}
		case "content":
			var parts []string
			for _, c := range blocks(b.Source.Content) {
				parts = append(parts, blockText(c))
			}
			return strings.Join(parts, "\n")
		}
	}
	return ""
}

type directive struct{ name, argument string }

var directivePattern = regexp.MustCompile(`\bSTUB_(REPLY|RECALL|ASK|STEPS|HOLD|LONG|MODEL|SYSTEM|SILENT|LENGTH|TOOL)\b[ \t]*(.*)$`)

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
			if b.Type != "text" || strings.HasPrefix(b.Text, "<system-reminder") {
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
	for _, d := range directives {
		if d.name == "HOLD" {
			seconds, err := strconv.ParseFloat(d.argument, 64)
			if err != nil {
				return Text("STUB_ERROR STUB_HOLD needs seconds")
			}
			hold += time.Duration(min(120, seconds) * m.holdScale * float64(time.Second))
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
		r.Hold = hold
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
			return &Reply{Content: []Block{{Type: "text", Text: "STUB_TRUNCATED_PAYLOAD"}}, StopReason: "max_tokens", Hold: hold}
		case "SILENT":
			silent = true
		}
	}
	if silent {
		return &Reply{StopReason: stop, Hold: hold}
	}
	r := Text(strings.Join(lines, "\n"))
	r.Hold = hold
	return r
}
