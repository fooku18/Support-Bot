package llm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type anthropic struct {
	endpoint
	vertex bool
}

type antMessage struct {
	Role    string `json:"role"`
	Content []any  `json:"content"`
}

var ephemeral = map[string]string{"type": "ephemeral"}

func (a *anthropic) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	if !m.defers() {
		r.Findable = nil
	}
	tools, deferred := antTools(r)
	seen, sent := &seal{sha256.New()}, Sent{}
	seen.system(r.System, tools)
	body := map[string]any{
		"model":         m.ID,
		"max_tokens":    m.MaxOutput,
		"stream":        true,
		"cache_control": ephemeral,
	}
	system := antSystem(r.System)
	if len(system) > 0 {
		body["system"] = system
	}
	if len(tools) > 0 {
		sent.Choice = "auto"
		if r.NoTools {
			sent.Choice = "none"
		}
		body["tools"], body["tool_choice"] = append(tools, deferred.list...), map[string]string{"type": sent.Choice}
	}
	output := map[string]any{}
	if effort, think := antEffort(m.ID, r.Effort); effort != "" {
		output["effort"] = effort
		if think {
			body["thinking"] = map[string]string{"type": "adaptive"}
		}
	}
	if r.Schema != nil {
		output["format"] = map[string]any{"type": "json_schema", "schema": r.Schema}
	}
	if len(output) > 0 {
		body["output_config"] = output
	}
	sent.Tools, sent.System = mark(evenly(tools)), mark(evenly(system))
	sent.follow(evenly([]any{m.ID, body["thinking"], output}))
	body["messages"] = antMessages(r.Messages, deferred, seen, &sent)
	path, header := "/messages", map[string]string{"Anthropic-Version": "2023-06-01"}
	if a.vertex {
		delete(body, "model")
		body["anthropic_version"] = "vertex-2023-10-16"
		path, header = "/anthropic/models/"+m.ID+":streamRawPredict", nil
	}
	read := antReader{route: m.Route, seen: seen}
	err := a.stream(ctx, path, header, body, read.event)
	read.reply.Sent = sent
	return read.reply, err
}

var antModel = regexp.MustCompile(`claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:$|[-@])`)

func antVersion(id string) (family string, version int) {
	in := antModel.FindStringSubmatch(id)
	if in == nil {
		return "", 0
	}
	major, _ := strconv.Atoi(in[2])
	minor, _ := strconv.Atoi(in[3])
	return in[1], major*100 + minor
}

func antEffort(id, effort string) (level string, think bool) {
	family, version := antVersion(id)
	if effort == "" || version == 0 {
		return effort, false
	}
	switch {
	case version >= 500:
		return effort, false
	case version >= 407:
		return effort, true
	case version == 406 && effort == "xhigh":
		return "high", true
	case version == 406:
		return effort, true
	case version == 405 && family == "opus":
		return atMost(effort, "high"), false
	}
	return "", false
}

var efforts = []string{"low", "medium", "high", "xhigh", "max"}

func atMost(effort, highest string) string {
	if slices.Index(efforts, effort) > slices.Index(efforts, highest) {
		return highest
	}
	return effort
}

func antSystem(parts []string) []any {
	out := make([]any, 0, len(parts))
	for i, p := range parts {
		block := map[string]any{"type": "text", "text": p}
		if i == len(parts)-1 {
			block["cache_control"] = ephemeral
		}
		out = append(out, block)
	}
	return out
}

type antDeferred struct {
	list   []any
	byName map[string]any
}

func (d antDeferred) in(b Block) []any {
	var out []any
	for _, name := range b.Loads {
		if d.byName[name] != nil {
			out = append(out, map[string]string{"type": "tool_reference", "tool_name": name})
		}
	}
	return out
}

func (d antDeferred) definitions(b Block) []any {
	var out []any
	for _, name := range b.Loads {
		if d.byName[name] != nil {
			out = append(out, d.byName[name])
		}
	}
	return out
}

func antTool(t ToolDef) map[string]any {
	return map[string]any{"name": t.Name, "description": t.Description, "input_schema": t.Input, "eager_input_streaming": true}
}

func antTools(r Request) ([]any, antDeferred) {
	referred := map[string]bool{}
	for _, m := range r.Messages {
		for _, b := range m.Blocks {
			for _, name := range b.Loads {
				referred[name] = true
			}
		}
	}
	findable := func(name string) bool {
		return slices.ContainsFunc(r.Findable, func(t ToolDef) bool { return t.Name == name })
	}
	read, whole := make([]any, 0, len(r.Tools)+len(r.Findable)+1), map[string]bool{}
	for _, t := range r.Tools {
		if !referred[t.Name] || !findable(t.Name) {
			read, whole[t.Name] = append(read, antTool(t)), true
		}
	}
	if r.Searches > 0 {
		read = append(read, map[string]any{"type": "web_search_20250305", "name": "web_search", "max_uses": r.Searches})
	}
	deferred := antDeferred{byName: map[string]any{}}
	for _, t := range r.Findable {
		if !whole[t.Name] {
			one := antTool(t)
			one["defer_loading"] = true
			deferred.list, deferred.byName[t.Name] = append(deferred.list, one), one
		}
	}
	return read, deferred
}

type seal struct{ hash.Hash }

func (s *seal) system(parts []string, tools []any) {
	s.add("system", Block{}, parts)
	encoded := map[string]any{}
	for _, t := range tools {
		encoded[t.(map[string]any)["name"].(string)] = t
	}
	s.add("tools", Block{}, encoded)
}

func (s *seal) add(who Role, b Block, sent any) {
	s.put(who, b.MIME, plainly(b, sent))
}

func (s *seal) put(who Role, kind string, sent []byte) {
	s.Write([]byte("\n" + string(who) + " " + kind + "\n"))
	s.Write(sent)
}

func plainly(b Block, sent any) []byte {
	if b.Data != nil {
		return b.Data
	}
	return evenly(sent)
}

func evenly(sent any) []byte {
	var plain any
	raw, _ := json.Marshal(sent)
	json.Unmarshal(raw, &plain)
	raw, _ = json.Marshal(plain)
	return raw
}

func (s *seal) now() string { return hex.EncodeToString(s.Sum(nil))[:24] }

type antPart struct {
	message   int
	role      Role
	content   any
	reasoning bool
	raw       []byte
	defines   []byte
}

func antMessages(all []Message, deferred antDeferred, seen *seal, sent *Sent) []antMessage {
	if last := len(all) - 1; last >= 0 && all[last].Role == Assistant && !slices.ContainsFunc(all[last].Blocks, func(b Block) bool { return b.Kind == Search }) {
		all = append(slices.Clone(all), Message{Role: User, Blocks: []Block{{Kind: Text, Text: "Continue."}}})
	}
	never := antNeverRan(all)
	var parts []antPart
	changed := -1
	for i, m := range all {
		for _, b := range m.Blocks {
			if b.Kind == Search && never[b.ID] {
				continue
			}
			part := antPart{message: i, role: m.Role, content: antBlock(b), reasoning: b.Kind == Reasoning}
			if loaded := deferred.in(b); len(loaded) > 0 {
				part.content = map[string]any{"type": "tool_result", "tool_use_id": b.ID, "content": loaded}
				part.defines = evenly(deferred.definitions(b))
			}
			part.raw = plainly(b, part.content)
			if !part.reasoning {
				seen.put(m.Role, b.MIME, part.raw)
				if part.defines != nil {
					seen.put("tools", "", part.defines)
				}
			} else if b.Seal != seen.now() {
				changed = len(parts)
			}
			parts = append(parts, part)
		}
	}
	var out []antMessage
	last := -1
	for i, p := range parts {
		if p.reasoning && i <= changed {
			continue
		}
		if p.message != last {
			out, last = append(out, antMessage{Role: string(p.role)}), p.message
		}
		out[len(out)-1].Content = append(out[len(out)-1].Content, p.content)
		sent.follow([]byte(p.role), p.raw, p.defines)
	}
	return out
}

func antNeverRan(all []Message) map[string]bool {
	open, never := map[string]bool{}, map[string]bool{}
	for _, m := range all {
		for _, b := range m.Blocks {
			switch {
			case b.Kind == Search && open[b.ID]:
				delete(open, b.ID)
			case b.Kind == Search:
				open[b.ID] = true
			case m.Role == User && b.Kind != Result:
				maps.Copy(never, open)
				clear(open)
			}
		}
	}
	return never
}

func antBlock(b Block) any {
	if b.Native != nil {
		return b.Native
	}
	switch b.Kind {
	case Call:
		return map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": b.Input}
	case Result:
		return map[string]any{"type": "tool_result", "tool_use_id": b.ID, "content": b.Text, "is_error": b.Error}
	case Image:
		return map[string]any{"type": "image", "source": antSource(b)}
	case Document:
		if strings.HasPrefix(b.MIME, "text/") {
			return map[string]any{"type": "document", "source": map[string]string{"type": "text", "media_type": "text/plain", "data": string(b.Data)}}
		}
		return map[string]any{"type": "document", "source": antSource(b)}
	}
	return map[string]string{"type": "text", "text": b.Text}
}

func antSource(b Block) map[string]any {
	return map[string]any{"type": "base64", "media_type": b.MIME, "data": b.Data}
}

type antEvent struct {
	Type    string
	Message struct {
		Content []json.RawMessage
		Usage   antUsage
	}
	ContentBlock json.RawMessage `json:"content_block"`
	Delta        struct {
		Text        string
		PartialJSON string `json:"partial_json"`
		Thinking    string
		Signature   string
		Citation    json.RawMessage
		StopReason  string `json:"stop_reason"`
	}
	Usage antUsage
	problem
}

type antUsage struct {
	Input      int `json:"input_tokens"`
	Output     int `json:"output_tokens"`
	CacheRead  int `json:"cache_read_input_tokens"`
	CacheWrite int `json:"cache_creation_input_tokens"`
	Server     struct {
		Searches int `json:"web_search_requests"`
	} `json:"server_tool_use"`
}

type antReader struct {
	route       string
	seen        *seal
	reply       Reply
	open        map[string]json.RawMessage
	text, input strings.Builder
	citations   []json.RawMessage
}

func (a *antReader) event(data []byte) error {
	var e antEvent
	if json.Unmarshal(data, &e) != nil {
		return &Failure{Reason: "an event of the answer is unreadable", Retry: true}
	}
	switch e.Type {
	case "message_start":
		a.count(e.Message.Usage)
		for _, whole := range e.Message.Content {
			if err := a.begin(whole); err != nil {
				return err
			}
			a.input.Write(a.open["input"])
			json.Unmarshal(a.open["citations"], &a.citations)
			a.finish()
		}
	case "content_block_start":
		return a.begin(e.ContentBlock)
	case "content_block_delta":
		a.text.WriteString(e.Delta.Text + e.Delta.Thinking)
		a.input.WriteString(e.Delta.PartialJSON)
		if e.Delta.Signature != "" {
			a.set("signature", e.Delta.Signature)
		}
		if e.Delta.Citation != nil {
			a.citations = append(a.citations, e.Delta.Citation)
		}
	case "content_block_stop":
		a.finish()
	case "message_delta":
		a.count(e.Usage)
		stop, err := antStop(e.Delta.StopReason)
		if a.reply.Stop = stop; err != nil {
			return err
		}
	case "message_stop":
		return errEnded
	case "error":
		return antFailure(e.problem)
	}
	return nil
}

func (a *antReader) begin(block json.RawMessage) error {
	a.open, a.citations = map[string]json.RawMessage{}, nil
	a.text.Reset()
	a.input.Reset()
	if json.Unmarshal(block, &a.open) != nil {
		return &Failure{Reason: "a block of the answer is unreadable", Retry: true}
	}
	a.text.WriteString(a.field("text") + a.field("thinking"))
	return nil
}

func (a *antReader) count(u antUsage) {
	t := &a.reply.Usage
	t.Input, t.Output = max(t.Input, u.Input), max(t.Output, u.Output)
	t.CacheRead, t.CacheWrite = max(t.CacheRead, u.CacheRead), max(t.CacheWrite, u.CacheWrite)
	t.Searches = max(t.Searches, u.Server.Searches)
}

func (a *antReader) field(name string) string {
	var value string
	json.Unmarshal(a.open[name], &value)
	return value
}

func (a *antReader) set(name string, value any) {
	a.open[name], _ = json.Marshal(value)
}

func (a *antReader) finish() {
	b := Block{Kind: Native, Route: a.route}
	switch kind := a.field("type"); kind {
	case "text":
		a.set("text", a.text.String())
		b.Kind, b.Text = Text, a.text.String()
		if strings.TrimSpace(b.Text) == "" {
			return
		}
		if len(a.citations) > 0 {
			a.set("citations", a.citations)
			b.Text = antCite(b.Text, a.citations)
		}
	case "thinking":
		if a.field("signature") == "" {
			return
		}
		a.set("thinking", a.text.String())
		b.Kind = Reasoning
	case "redacted_thinking":
		b.Kind = Reasoning
	case "tool_use", "server_tool_use":
		input, valid := object(a.input.String())
		a.open["input"] = input
		if kind == "tool_use" {
			b.Kind, b.ID, b.Name, b.Input, b.Error = Call, a.field("id"), a.field("name"), input, !valid
		} else if a.field("name") == "web_search" {
			var query struct{ Query string }
			json.Unmarshal(input, &query)
			b.Kind, b.ID, b.Text = Search, a.field("id"), query.Query
		}
	case "web_search_tool_result":
		b.Kind, b.ID = Search, a.field("tool_use_id")
		b.Error = json.Unmarshal(a.open["content"], &b.Sources) != nil
	}
	b.Native, _ = json.Marshal(a.open)
	if b.Kind == Reasoning {
		b.Seal = a.seen.now()
	} else {
		a.seen.add(Assistant, b, b.Native)
	}
	a.reply.Blocks = append(a.reply.Blocks, b)
}

func antCite(text string, citations []json.RawMessage) string {
	for _, raw := range citations {
		var c Source
		if json.Unmarshal(raw, &c) == nil {
			text = citeAfter(text, c.URL)
		}
	}
	return text
}

func antStop(reason string) (Stop, error) {
	switch reason {
	case "end_turn", "stop_sequence":
		return StopEnd, nil
	case "tool_use":
		return StopCalls, nil
	case "pause_turn":
		return StopPause, nil
	case "refusal":
		return StopRefuse, nil
	case "schema_enforcement_failed":
		return StopLength, &Failure{Reason: "the answer did not match its schema", Retry: true}
	}
	return StopLength, nil
}

func antFailure(p problem) *Failure {
	f := &Failure{Reason: p.detail(), Retry: true}
	switch p.Error.Type {
	case "overloaded_error":
		f.Status = 529
	case "rate_limit_error":
		f.Status = http.StatusTooManyRequests
	case "invalid_request_error", "authentication_error", "permission_error", "not_found_error":
		f.Status, f.Retry = http.StatusBadRequest, false
	}
	return f
}
