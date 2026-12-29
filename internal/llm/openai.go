package llm

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

type openAI struct{ endpoint }

func (o *openAI) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	effort, reasons := oaiEffort(m.ID, r.Effort)
	include := []string{}
	body := map[string]any{
		"model":             m.ID,
		"max_output_tokens": m.MaxOutput,
		"stream":            true,
		"store":             false,
		"input":             oaiInput(r),
	}
	if reasons {
		include = append(include, "reasoning.encrypted_content")
	}
	if effort != "" {
		body["reasoning"] = map[string]string{"effort": effort}
	}
	tools := make([]any, 0, len(r.Tools)+1)
	for _, t := range r.Tools {
		tools = append(tools, map[string]any{"type": "function", "name": t.Name, "description": t.Description, "parameters": t.Input, "strict": false})
	}
	if r.Searches > 0 {
		tools = append(tools, map[string]any{"type": "web_search", "external_web_access": true})
		include = append(include, "web_search_call.action.sources")
		body["max_tool_calls"] = r.Searches
	}
	if len(tools) > 0 {
		choice := "auto"
		if r.NoTools {
			choice = "none"
		}
		body["tools"], body["tool_choice"] = tools, choice
	}
	if len(include) > 0 {
		body["include"] = include
	}
	if r.Schema != nil {
		body["text"] = map[string]any{"format": map[string]any{"type": "json_schema", "name": "answer", "strict": true, "schema": r.Schema}}
	}
	read := oaiReader{route: m.Route}
	err := o.stream(ctx, "/responses", nil, body, read.event)
	return read.finish(), err
}

var (
	gptModel = regexp.MustCompile(`(?:^|[/-])gpt-(\d+)(?:\.(\d+))?`)
	oModel   = regexp.MustCompile(`(?:^|/)o\d`)
)

func oaiEffort(id, effort string) (level string, reasons bool) {
	in := gptModel.FindStringSubmatch(id)
	if in == nil {
		if oModel.MatchString(id) {
			return atMost(effort, "high"), true
		}
		return effort, true
	}
	major, _ := strconv.Atoi(in[1])
	minor, _ := strconv.Atoi(in[2])
	switch version := major*100 + minor; {
	case version >= 506:
		return effort, true
	case version >= 502:
		return atMost(effort, "xhigh"), true
	case version >= 500:
		return atMost(effort, "high"), true
	}
	return "", false
}

func oaiInput(r Request) []any {
	var out []any
	if len(r.System) > 0 {
		parts := make([]any, 0, len(r.System))
		for _, p := range r.System {
			parts = append(parts, oaiText(p))
		}
		out = append(out, map[string]any{"role": "developer", "content": parts})
	}
	for _, m := range r.Messages {
		var said []any
		for _, b := range m.Blocks {
			switch {
			case b.Native != nil:
				out = append(out, b.Native)
			case b.Kind == Call:
				out = append(out, map[string]any{"type": "function_call", "call_id": b.ID, "name": b.Name, "arguments": string(b.Input)})
			case b.Kind == Result:
				out = append(out, map[string]any{"type": "function_call_output", "call_id": b.ID, "output": b.Text})
			case m.Role == Assistant:
				out = append(out, map[string]any{"role": "assistant", "content": b.Text})
			default:
				said = append(said, oaiPart(b))
			}
		}
		if len(said) > 0 {
			out = append(out, map[string]any{"role": "user", "content": said})
		}
	}
	return out
}

func oaiText(text string) any { return map[string]string{"type": "input_text", "text": text} }

func oaiPart(b Block) any {
	inline := "data:" + b.MIME + ";base64," + base64.StdEncoding.EncodeToString(b.Data)
	switch {
	case b.Kind == Image:
		return map[string]string{"type": "input_image", "image_url": inline, "detail": "auto"}
	case b.Kind == Document && strings.HasPrefix(b.MIME, "text/"):
		return oaiText(string(b.Data))
	case b.Kind == Document:
		return map[string]string{"type": "input_file", "filename": cmp.Or(b.Name, "document.pdf"), "file_data": inline}
	}
	return oaiText(b.Text)
}

type oaiEvent struct {
	Type     string
	Item     json.RawMessage
	Response struct {
		problem
		Incomplete struct{ Reason string } `json:"incomplete_details"`
		Usage      struct {
			Input   int `json:"input_tokens"`
			Output  int `json:"output_tokens"`
			Details struct {
				Read  int `json:"cached_tokens"`
				Write int `json:"cache_write_tokens"`
			} `json:"input_tokens_details"`
		}
	}
	problem
	Code, Message string
}

type oaiItem struct {
	Type, Phase, Name, Arguments, Status, ID string
	CallID                                   string `json:"call_id"`
	Encrypted                                string `json:"encrypted_content"`
	Content                                  []struct {
		Type, Text  string
		Annotations []span
	}
	Action struct {
		Type    string
		Query   string
		Queries []string
		URL     string
		Sources []Source
	}
}

type oaiReader struct {
	route   string
	reply   Reply
	refused bool
	calls   bool
	answers bool
	aside   []int
}

func (o *oaiReader) event(data []byte) error {
	var e oaiEvent
	if json.Unmarshal(data, &e) != nil {
		return &Failure{Reason: "an event of the answer is unreadable", Retry: true}
	}
	switch e.Type {
	case "response.output_item.done":
		return o.item(e.Item)
	case "response.completed", "response.incomplete":
		u := e.Response.Usage
		o.reply.Usage.Input = u.Input - u.Details.Read - u.Details.Write
		o.reply.Usage.Output, o.reply.Usage.CacheRead, o.reply.Usage.CacheWrite = u.Output, u.Details.Read, u.Details.Write
		o.reply.Stop = StopEnd
		switch {
		case o.refused || e.Response.Incomplete.Reason == "content_filter":
			o.reply.Stop = StopRefuse
		case e.Type == "response.incomplete":
			o.reply.Stop = StopLength
		case o.calls:
			o.reply.Stop = StopCalls
		}
		return errEnded
	case "response.failed":
		return oaiFailure(e.Response.problem)
	case "error":
		if e.problem.Error.Message == "" {
			e.problem.Error.Message, e.problem.Error.Code = e.Message, e.Code
		}
		return oaiFailure(e.problem)
	}
	return nil
}

func oaiFailure(p problem) *Failure {
	f := &Failure{Reason: p.detail(), Retry: true}
	switch code, _ := p.Error.Code.(string); {
	case code == "rate_limit_exceeded":
		f.Status = http.StatusTooManyRequests
	case code == "server_is_overloaded", code == "slow_down":
		f.Status = http.StatusServiceUnavailable
	case code == "insufficient_quota", code == "invalid_prompt", code == "context_length_exceeded", code == "invalid_request_error", strings.Contains(code, "image"), strings.Contains(code, "file"):
		f.Status, f.Retry = http.StatusBadRequest, false
	}
	return f
}

func (o *oaiReader) item(raw json.RawMessage) error {
	var item oaiItem
	if json.Unmarshal(raw, &item) != nil {
		return &Failure{Reason: "a part of the answer is unreadable", Retry: true}
	}
	b := Block{Kind: Native, Route: o.route, Native: raw}
	switch item.Type {
	case "message":
		b.Kind = Text
		for _, c := range item.Content {
			o.refused = o.refused || c.Type == "refusal"
			cited := c.Annotations[:0]
			for _, a := range c.Annotations {
				if a.Type == "url_citation" {
					cited = append(cited, a)
				}
			}
			b.Text += citeWithin(c.Text, cited)
		}
		if item.Phase == "commentary" {
			o.aside = append(o.aside, len(o.reply.Blocks))
		} else {
			o.answers = true
		}
	case "function_call":
		input, valid := object(item.Arguments)
		b.Kind, b.ID, b.Name, b.Input, b.Error = Call, item.CallID, item.Name, input, !valid
		o.calls = true
	case "reasoning":
		if item.Encrypted == "" {
			return nil
		}
		b.Kind = Reasoning
	case "web_search_call":
		b.Kind, b.ID, b.Sources, b.Error = Search, item.ID, item.Action.Sources, item.Status == "failed"
		b.Text = cmp.Or(item.Action.Query, strings.Join(item.Action.Queries, "; "), item.Action.URL)
		if item.Action.Type == "" || item.Action.Type == "search" {
			o.reply.Usage.Searches++
		}
	}
	o.reply.Blocks = append(o.reply.Blocks, b)
	return nil
}

func (o *oaiReader) finish() Reply {
	if o.answers {
		for _, i := range o.aside {
			o.reply.Blocks[i].Kind = Native
		}
	}
	return o.reply
}
