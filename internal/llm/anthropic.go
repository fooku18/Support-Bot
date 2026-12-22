package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Anthropic struct {
	HTTP *http.Client
	Base string
	Key  string
}

const routeAnthropic = "anthropic"

type antMessage struct {
	Role    string `json:"role"`
	Content []any  `json:"content"`
}

func (a *Anthropic) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	body := map[string]any{
		"model":         m.ID,
		"max_tokens":    maxOutput(m),
		"stream":        true,
		"cache_control": map[string]string{"type": "ephemeral"},
		"system":        antSystem(r.System),
		"messages":      antMessages(r.Messages),
	}
	if r.Effort != "" {
		body["output_config"] = map[string]string{"effort": r.Effort}
	}
	if len(r.Tools) > 0 {
		tools := make([]any, 0, len(r.Tools))
		for _, t := range r.Tools {
			tools = append(tools, map[string]any{"name": t.Name, "description": t.Description, "input_schema": t.Input, "eager_input_streaming": true})
		}
		body["tools"] = tools
		choice := "auto"
		if r.NoTools {
			choice = "none"
		}
		body["tool_choice"] = map[string]string{"type": choice}
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return Reply{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(strings.TrimSuffix(a.Base, "/"), "/v1")+"/v1/messages", bytes.NewReader(raw))
	if err != nil {
		return Reply{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Api-Key", a.Key)
	req.Header.Set("Anthropic-Version", "2023-06-01")
	res, err := a.HTTP.Do(req)
	if err != nil {
		return Reply{}, &Failure{Reason: "no connection", Retry: true}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return Reply{}, httpFailure(res)
	}
	return readAnthropic(res.Body)
}

func maxOutput(m Model) int {
	if m.MaxOutput > 0 {
		return m.MaxOutput
	}
	return 32_000
}

func httpFailure(res *http.Response) *Failure {
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	var body struct {
		Error struct{ Type, Message string }
	}
	json.Unmarshal(raw, &body)
	f := &Failure{Status: res.StatusCode, Reason: strings.TrimSpace(body.Error.Type + " " + body.Error.Message)}
	seconds, _ := strconv.Atoi(res.Header.Get("Retry-After"))
	f.RetryAfter = time.Duration(seconds) * time.Second
	switch res.StatusCode {
	case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, 529:
		f.Retry = true
	case http.StatusNotFound:
		f.Retry = !strings.Contains(res.Header.Get("Content-Type"), "json")
	}
	return f
}

func antSystem(parts []string) []any {
	out := make([]any, 0, len(parts))
	for _, p := range parts {
		out = append(out, map[string]string{"type": "text", "text": p})
	}
	return out
}

func antMessages(all []Message) []antMessage {
	out := make([]antMessage, 0, len(all))
	for _, m := range all {
		content := make([]any, 0, len(m.Blocks))
		for _, b := range m.Blocks {
			if v := antBlock(b); v != nil {
				content = append(content, v)
			}
		}
		if len(content) > 0 {
			out = append(out, antMessage{string(m.Role), content})
		}
	}
	return out
}

func antBlock(b Block) any {
	if b.Native != nil && b.Route == routeAnthropic {
		return b.Native
	}
	switch b.Kind {
	case Text:
		if strings.TrimSpace(b.Text) == "" {
			return nil
		}
		return map[string]string{"type": "text", "text": b.Text}
	case Call:
		return map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": b.Input}
	case Image:
		return map[string]any{"type": "image", "source": antSource(b)}
	case Document:
		if strings.HasPrefix(b.MIME, "text/") {
			return map[string]any{"type": "document", "source": map[string]string{"type": "text", "media_type": "text/plain", "data": string(b.Data)}}
		}
		return map[string]any{"type": "document", "source": antSource(b)}
	case Result:
		return map[string]any{"type": "tool_result", "tool_use_id": b.ID, "content": b.Text, "is_error": b.Error}
	}
	return nil
}

func antSource(b Block) map[string]any {
	return map[string]any{"type": "base64", "media_type": b.MIME, "data": b.Data}
}

type antEvent struct {
	Type    string
	Index   int
	Message struct {
		Usage antUsage
	}
	ContentBlock json.RawMessage `json:"content_block"`
	Delta        struct {
		Type        string
		Text        string
		PartialJSON string          `json:"partial_json"`
		Thinking    string          `json:"thinking"`
		Signature   string          `json:"signature"`
		Citation    json.RawMessage `json:"citation"`
		StopReason  string          `json:"stop_reason"`
	}
	Usage antUsage
	Error struct{ Type, Message string }
}

type antUsage struct {
	Input      int `json:"input_tokens"`
	Output     int `json:"output_tokens"`
	CacheRead  int `json:"cache_read_input_tokens"`
	CacheWrite int `json:"cache_creation_input_tokens"`
}

func readAnthropic(body io.Reader) (Reply, error) {
	var reply Reply
	var open map[string]any
	var text, input strings.Builder
	started, ended := false, false
	scan := bufio.NewScanner(body)
	scan.Buffer(nil, 16<<20)
	for scan.Scan() {
		data, ok := strings.CutPrefix(scan.Text(), "data:")
		if !ok {
			continue
		}
		var e antEvent
		if err := json.Unmarshal([]byte(data), &e); err != nil {
			return Reply{}, &Failure{Reason: "unreadable stream", Retry: true, Started: started}
		}
		switch e.Type {
		case "message_start":
			reply.Usage = Usage{e.Message.Usage.Input, e.Message.Usage.Output, e.Message.Usage.CacheRead, e.Message.Usage.CacheWrite}
		case "content_block_start":
			started = true
			open = map[string]any{}
			text.Reset()
			input.Reset()
			if err := json.Unmarshal(e.ContentBlock, &open); err != nil {
				return Reply{}, &Failure{Reason: "unreadable block", Started: true}
			}
			for _, key := range []string{"text", "thinking"} {
				if v, _ := open[key].(string); v != "" {
					text.WriteString(v)
				}
			}
		case "content_block_delta":
			text.WriteString(e.Delta.Text + e.Delta.Thinking)
			input.WriteString(e.Delta.PartialJSON)
			if e.Delta.Signature != "" {
				open["signature"] = e.Delta.Signature
			}
			if e.Delta.Citation != nil {
				list, _ := open["citations"].([]any)
				open["citations"] = append(list, e.Delta.Citation)
			}
		case "content_block_stop":
			block, err := antFinish(open, text.String(), input.String())
			if err != nil {
				return Reply{}, err
			}
			reply.Blocks = append(reply.Blocks, block)
		case "message_delta":
			reply.Stop = antStop(e.Delta.StopReason)
			reply.Usage.Output = max(reply.Usage.Output, e.Usage.Output)
		case "message_stop":
			ended = true
		case "error":
			return Reply{}, &Failure{Reason: e.Error.Type + " " + e.Error.Message, Retry: true, Started: started}
		}
	}
	if !ended {
		return Reply{}, &Failure{Reason: "the stream broke off", Retry: true, Started: started}
	}
	return reply, nil
}

func antFinish(open map[string]any, text, input string) (Block, error) {
	kind, _ := open["type"].(string)
	b := Block{Kind: Native, Route: routeAnthropic}
	switch kind {
	case "text":
		open["text"] = text
		b.Kind, b.Text = Text, text
		if strings.TrimSpace(text) == "" {
			return Block{Kind: Text}, nil
		}
	case "thinking":
		open["thinking"] = text
	case "tool_use", "server_tool_use":
		if input == "" {
			input = "{}"
		}
		if !json.Valid([]byte(input)) {
			input = `{}`
			open["broken"] = true
		}
		open["input"] = json.RawMessage(input)
		if kind == "tool_use" {
			b.Kind = Call
			b.ID, _ = open["id"].(string)
			b.Name, _ = open["name"].(string)
			b.Input = json.RawMessage(input)
			b.Error = open["broken"] != nil
			delete(open, "broken")
		}
	}
	raw, err := json.Marshal(open)
	b.Native = raw
	return b, err
}

func antStop(reason string) Stop {
	switch reason {
	case "end_turn", "stop_sequence":
		return StopEnd
	case "tool_use":
		return StopCalls
	case "pause_turn":
		return StopPause
	case "refusal":
		return StopRefuse
	}
	return StopLength
}
