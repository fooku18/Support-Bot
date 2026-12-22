package llm

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type gemini struct{ endpoint }

type gemContent struct {
	Role  string `json:"role"`
	Parts []any  `json:"parts"`
}

func (g *gemini) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	version := gemVersion(m.ID)
	generation := map[string]any{"maxOutputTokens": m.MaxOutput}
	if think := gemThinking(m.ID, version, r.Effort); think != nil {
		generation["thinkingConfig"] = think
	}
	if r.Schema != nil {
		generation["responseMimeType"], generation["responseJsonSchema"] = "application/json", r.Schema
	}
	body := map[string]any{"contents": gemContents(r.Messages, version >= 300), "generationConfig": generation}
	if len(r.System) > 0 {
		parts := make([]any, 0, len(r.System))
		for _, p := range r.System {
			parts = append(parts, map[string]string{"text": p})
		}
		body["systemInstruction"] = map[string]any{"parts": parts}
	}
	if len(r.Tools) > 0 {
		declared := make([]any, 0, len(r.Tools))
		for _, t := range r.Tools {
			declared = append(declared, map[string]any{"name": t.Name, "description": t.Description, "parametersJsonSchema": t.Input})
		}
		body["tools"] = []any{map[string]any{"functionDeclarations": declared}}
		if r.NoTools {
			body["toolConfig"] = map[string]any{"functionCallingConfig": map[string]string{"mode": "NONE"}}
		}
	}
	read := gemReader{route: m.Route}
	err := g.stream(ctx, "/google/models/"+m.ID+":streamGenerateContent?alt=sse", nil, body, read.event)
	if read.finish != "" {
		err = nil
	}
	return read.end(), err
}

var gemModel = regexp.MustCompile(`gemini-(\d+)(?:\.(\d+))?`)

func gemVersion(id string) int {
	in := gemModel.FindStringSubmatch(id)
	if in == nil {
		return 300
	}
	major, _ := strconv.Atoi(in[1])
	minor, _ := strconv.Atoi(in[2])
	return major*100 + minor
}

func gemThinking(id string, version int, effort string) map[string]any {
	switch {
	case effort == "" || version < 205:
		return nil
	case version >= 300:
		highest := "high"
		if strings.Contains(id, "gemini-4-hydrogen") || strings.Contains(id, "gemini-4-neon") || strings.Contains(id, "gemini-helium") {
			highest = "xhigh"
		}
		return map[string]any{"thinkingLevel": atMost(effort, highest)}
	}
	budget := map[string]int{"low": 6_554, "medium": 19_661}[effort]
	if budget == 0 {
		budget = 24_576
		if strings.Contains(id, "2.5-pro") {
			budget = 32_768
		}
	}
	return map[string]any{"thinkingBudget": budget}
}

const unsignedCall = "skip_thought_signature_validator"

func gemContents(all []Message, signed bool) []gemContent {
	out, given := make([]gemContent, 0, len(all)), map[string]string{}
	for _, m := range all {
		content := gemContent{Role: "user"}
		if m.Role == Assistant {
			content.Role = "model"
		}
		foreign := signed && !slices.ContainsFunc(m.Blocks, func(b Block) bool { return b.Native != nil })
		for _, b := range m.Blocks {
			if b.Kind == Call && b.Native != nil {
				given[b.ID] = gemCallID(b.Native)
			}
			part := gemPart(b, given[b.ID])
			if call, ok := part.(map[string]any); ok && foreign && b.Kind == Call {
				call["thoughtSignature"], foreign = unsignedCall, false
			}
			content.Parts = append(content.Parts, part)
		}
		out = append(out, content)
	}
	return out
}

func gemCallID(native json.RawMessage) string {
	var p struct{ FunctionCall struct{ ID string } }
	json.Unmarshal(native, &p)
	return p.FunctionCall.ID
}

func gemPart(b Block, call string) any {
	switch {
	case b.Native != nil:
		return b.Native
	case b.Kind == Call:
		return map[string]any{"functionCall": map[string]any{"name": b.Name, "args": b.Input}}
	case b.Kind == Result:
		field := "result"
		if b.Error {
			field = "error"
		}
		response := map[string]any{"name": b.Name, "response": map[string]string{field: b.Text}}
		if call != "" {
			response["id"] = call
		}
		return map[string]any{"functionResponse": response}
	case b.Kind == Document && strings.HasPrefix(b.MIME, "text/"):
		return map[string]string{"text": string(b.Data)}
	case b.Kind == Image || b.Kind == Document:
		return map[string]any{"inlineData": map[string]any{"mimeType": b.MIME, "data": b.Data}}
	}
	return map[string]string{"text": b.Text}
}

type gemEvent struct {
	problem
	Candidates []struct {
		Content      struct{ Parts []json.RawMessage }
		FinishReason string
	}
	PromptFeedback struct{ BlockReason string }
	UsageMetadata  *struct {
		PromptTokenCount, ToolUsePromptTokenCount, CachedContentTokenCount, CandidatesTokenCount, ThoughtsTokenCount int
	}
}

type gemReader struct {
	route  string
	reply  Reply
	text   strings.Builder
	finish string
	calls  bool
}

func (g *gemReader) event(data []byte) error {
	var e gemEvent
	if json.Unmarshal(data, &e) != nil {
		return &Failure{Reason: "an event of the answer is unreadable", Retry: true}
	}
	if e.Error.Message != "" || e.Error.Status != "" {
		f := &Failure{Reason: e.detail(), Retry: true}
		if code, _ := e.Error.Code.(float64); code == http.StatusTooManyRequests || code == http.StatusServiceUnavailable {
			f.Status = int(code)
		} else if code == http.StatusBadRequest {
			f.Status, f.Retry = int(code), false
		}
		return f
	}
	if u := e.UsageMetadata; u != nil {
		g.reply.Usage = Usage{Input: u.PromptTokenCount + u.ToolUsePromptTokenCount - u.CachedContentTokenCount, Output: u.CandidatesTokenCount + u.ThoughtsTokenCount, CacheRead: u.CachedContentTokenCount}
	}
	if e.PromptFeedback.BlockReason != "" {
		g.finish = "SAFETY"
	}
	if len(e.Candidates) == 0 {
		return nil
	}
	for _, raw := range e.Candidates[0].Content.Parts {
		if err := g.part(raw); err != nil {
			return err
		}
	}
	reason := e.Candidates[0].FinishReason
	if strings.Contains(reason, "TOOL_CALL") || strings.Contains(reason, "MALFORMED") {
		return &Failure{Reason: "the model wrote a tool call that Google could not read: " + reason, Retry: true}
	}
	g.finish = cmp.Or(reason, g.finish)
	return nil
}

func (g *gemReader) part(raw json.RawMessage) error {
	var p struct {
		Text         string
		Thought      bool
		Signature    string `json:"thoughtSignature"`
		FunctionCall *struct {
			Name string
			Args json.RawMessage
		}
	}
	if json.Unmarshal(raw, &p) != nil {
		return &Failure{Reason: "a part of the answer is unreadable", Retry: true}
	}
	b := Block{Kind: Native, Route: g.route, Native: raw}
	switch {
	case p.FunctionCall != nil:
		input, valid := object(string(p.FunctionCall.Args))
		b.Kind, b.ID, b.Name, b.Input, b.Error = Call, "call_"+rand.Text(), p.FunctionCall.Name, input, !valid
		g.calls = true
	case p.Thought && p.Signature == "":
		return nil
	case p.Signature == "" && p.Text != "":
		g.text.WriteString(p.Text)
		return nil
	case p.Signature == "":
		return nil
	case p.Thought || p.Text == "":
		b.Kind = Reasoning
	default:
		b.Kind, b.Text = Text, p.Text
	}
	g.flush()
	g.reply.Blocks = append(g.reply.Blocks, b)
	return nil
}

func (g *gemReader) flush() {
	if g.text.Len() > 0 {
		g.reply.Blocks = append(g.reply.Blocks, Block{Kind: Text, Text: g.text.String()})
		g.text.Reset()
	}
}

func (g *gemReader) end() Reply {
	g.flush()
	switch {
	case g.finish == "MAX_TOKENS" || g.finish == "CONTINUATION":
		g.reply.Stop = StopLength
	case g.finish == "STOP" && g.calls:
		g.reply.Stop = StopCalls
	case g.finish == "STOP":
		g.reply.Stop = StopEnd
	default:
		g.reply.Stop = StopRefuse
	}
	return g.reply
}
