package mcp

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"lumi/internal/rest"
)

const (
	preferred = "2025-06-18"
	mostPages = 20
	mostTools = 1000
	mostSaid  = 4_000
	mostNamed = 300

	unknownMethod  = -32601
	headerMismatch = -32020
	unknownVersion = -32022
)

var ErrVersion = errors.New("a version of MCP the bot does not know")

var spoken = []string{"2025-11-25", preferred, "2025-03-26", "2024-11-05"}

type Server struct {
	HTTP    *http.Client
	Name    string
	URL     string
	Token   func(ctx context.Context) (string, error)
	Refused func(token string)

	calls   atomic.Int64
	mu      sync.Mutex
	session *session
}

type session struct{ id, version string }

type Error struct {
	Service string          `json:"-"`
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

func (e *Error) Error() string { return e.Service + " refused the call: " + e.Message }

type Tool struct {
	Name         string          `json:"name"`
	Description  string          `json:"description"`
	InputSchema  json.RawMessage `json:"inputSchema"`
	OutputSchema json.RawMessage `json:"outputSchema"`
	Annotations  struct {
		ReadOnlyHint    *bool `json:"readOnlyHint"`
		DestructiveHint bool  `json:"destructiveHint"`
	} `json:"annotations"`
	Execution struct {
		TaskSupport string `json:"taskSupport"`
	} `json:"execution"`
}

type Result struct {
	Text  string
	Error bool
}

func (s *Server) Tools(ctx context.Context) ([]Tool, error) {
	all, err := s.list(ctx)
	if s.Refused != nil && rest.Status(err) == http.StatusUnauthorized {
		return s.list(ctx)
	}
	return all, err
}

func (s *Server) list(ctx context.Context) ([]Tool, error) {
	var all []Tool
	cursor, size := "", 0
	for range mostPages {
		var page struct {
			Tools      []json.RawMessage `json:"tools"`
			NextCursor string            `json:"nextCursor"`
		}
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		if err := s.request(ctx, "tools/list", params, &page); err != nil {
			return nil, err
		}
		for _, raw := range page.Tools {
			size += len(raw)
			var t Tool
			if json.Unmarshal(raw, &t) == nil && t.Name != "" {
				all = append(all, t)
			}
		}
		if len(all) > mostTools || size > mostBytes {
			break
		}
		if cursor = page.NextCursor; cursor == "" {
			return all, nil
		}
	}
	return nil, fmt.Errorf("%s lists more than %d tools, %d pages or %d MB of them", s.Name, mostTools, mostPages, mostBytes/1_000_000)
}

func (s *Server) Call(ctx context.Context, name string, arguments json.RawMessage) (Result, error) {
	return s.call(ctx, name, arguments, s.request)
}

func (s *Server) CallOnce(ctx context.Context, name string, arguments json.RawMessage) (Result, error) {
	return s.call(ctx, name, arguments, s.requestOnce)
}

func (s *Server) call(ctx context.Context, name string, arguments json.RawMessage, request func(ctx context.Context, method string, params, into any) error) (Result, error) {
	if len(arguments) == 0 || string(arguments) == "null" {
		arguments = json.RawMessage("{}")
	}
	var answer struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		StructuredContent json.RawMessage `json:"structuredContent"`
		IsError           bool            `json:"isError"`
	}
	if err := request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments}, &answer); err != nil {
		return Result{}, err
	}
	if answer.Content == nil && answer.StructuredContent == nil {
		return Result{}, s.unreadable(errEmpty)
	}
	var parts []string
	for _, c := range answer.Content {
		if c.Type == "text" {
			parts = append(parts, c.Text)
		} else {
			parts = append(parts, fmt.Sprintf("[non-text content omitted: %.32s]", c.Type))
		}
	}
	if len(parts) == 0 {
		parts = append(parts, string(answer.StructuredContent))
	}
	return Result{Text: strings.Join(parts, "\n"), Error: answer.IsError}, nil
}

func (s *Server) request(ctx context.Context, method string, params, into any) error {
	ended, err := s.attempt(ctx, method, params, into)
	if ended {
		_, err = s.attempt(ctx, method, params, into)
	}
	return err
}

func (s *Server) requestOnce(ctx context.Context, method string, params, into any) error {
	s.mu.Lock()
	s.session = nil
	s.mu.Unlock()
	_, err := s.attempt(ctx, method, params, into)
	return err
}

func (s *Server) attempt(ctx context.Context, method string, params, into any) (ended bool, err error) {
	at, err := s.open(ctx)
	if err != nil {
		return false, unsent{err}
	}
	_, err = s.send(ctx, at, method, params, into)
	status := rest.Status(err)
	if status != 0 && status != http.StatusTooManyRequests || errors.Is(err, ErrVersion) {
		s.forget(at)
	}
	return at.id != "" && (status == http.StatusNotFound || status == http.StatusBadRequest), err
}

func (s *Server) forget(at *session) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.session == at {
		s.session = nil
	}
}

func (s *Server) open(ctx context.Context) (*session, error) {
	s.mu.Lock()
	at := s.session
	s.mu.Unlock()
	if at != nil {
		return at, nil
	}
	var answer struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	header, err := s.send(ctx, &session{}, "initialize", map[string]any{
		"protocolVersion": preferred,
		"capabilities":    struct{}{},
		"clientInfo":      map[string]string{"name": "lumi", "version": "1.0.0"},
	}, &answer)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(spoken, answer.ProtocolVersion) {
		return nil, s.foreign(answer.ProtocolVersion)
	}
	at = &session{id: header.Get("Mcp-Session-Id"), version: answer.ProtocolVersion}
	if _, err := s.send(ctx, at, "notifications/initialized", nil, nil); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.session = at
	return at, nil
}

func (s *Server) send(ctx context.Context, at *session, method string, params, into any) (http.Header, error) {
	message := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		message["params"] = params
	}
	id := int64(0)
	if into != nil {
		id = s.calls.Add(1)
		message["id"] = id
	}
	body, err := json.Marshal(message)
	if err != nil {
		return nil, err
	}
	for attempt := 1; ; attempt++ {
		header, result, err := s.post(ctx, at, body, id)
		if rest.Again(ctx, err, attempt) {
			continue
		}
		if err != nil || into == nil {
			return header, err
		}
		if err := json.Unmarshal(result, into); err != nil {
			return nil, s.unreadable(err)
		}
		return header, nil
	}
}

func (s *Server) post(ctx context.Context, at *session, body []byte, id int64) (http.Header, json.RawMessage, error) {
	traced, connected := watched(ctx)
	req, err := http.NewRequestWithContext(traced, http.MethodPost, s.URL, bytes.NewReader(body))
	if err != nil || req.URL.Scheme != "https" {
		return nil, nil, fmt.Errorf("the address of %s must begin with https://", s.Name)
	}
	token, err := s.Token(ctx)
	if err != nil {
		return nil, nil, unsent{err}
	}
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	if at.version != "" {
		req.Header.Set("Mcp-Protocol-Version", at.version)
	}
	if at.id != "" {
		req.Header.Set("Mcp-Session-Id", at.id)
	}
	web := *s.HTTP
	web.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := web.Do(req)
	if err != nil {
		if err = rest.Lost(ctx, s.Name, err); !connected.Load() {
			err = unsent{err}
		}
		return nil, nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		if res.StatusCode == http.StatusUnauthorized && s.Refused != nil {
			s.Refused(token)
		}
		return nil, nil, s.refusal(res, at)
	}
	if id == 0 {
		return res.Header, nil, nil
	}
	result, err := answer(res, id, func(asked message) { s.reply(ctx, at, asked) })
	return res.Header, result, s.explain(ctx, at, err)
}

func (s *Server) reply(ctx context.Context, at *session, asked message) {
	reply := map[string]any{"jsonrpc": "2.0", "id": asked.ID}
	if asked.Method == "ping" {
		reply["result"] = struct{}{}
	} else {
		reply["error"] = map[string]any{"code": unknownMethod, "message": "Method not found"}
	}
	body, _ := json.Marshal(reply)
	s.post(ctx, at, body, 0)
}

func (s *Server) refusal(res *http.Response, at *session) error {
	raw, _ := io.ReadAll(io.LimitReader(res.Body, mostBytes))
	var m message
	if json.Unmarshal(raw, &m) == nil && m.Error != nil {
		if named := m.Error.versions(at); named != "" {
			return s.foreign(named)
		}
	}
	res.Body = io.NopCloser(bytes.NewReader(raw))
	return rest.Failure(s.Name, res)
}

func (e *Error) versions(at *session) string {
	newer, greeting := e.Code == headerMismatch || e.Code == unknownVersion, at.version == ""
	var data struct {
		Supported []string `json:"supported"`
	}
	if (newer || greeting) && json.Unmarshal(e.Data, &data) == nil && len(data.Supported) > 0 {
		return strings.Join(data.Supported, ", ")
	}
	if newer || greeting && e.Code == unknownMethod {
		return cmp.Or(e.Message, "it names none")
	}
	return ""
}

func (s *Server) foreign(named string) error {
	return fmt.Errorf("%s speaks %w: %q; the bot speaks %s", s.Name, ErrVersion, rest.Short(named, mostNamed), strings.Join(spoken, ", "))
}

func (s *Server) explain(ctx context.Context, at *session, err error) error {
	if refused, ok := errors.AsType[*Error](err); ok {
		if named := refused.versions(at); named != "" {
			return s.foreign(named)
		}
		refused.Service, refused.Message = s.Name, rest.Short(refused.Message, mostSaid)
		return refused
	}
	if tooLarge, ok := errors.AsType[*http.MaxBytesError](err); ok {
		return fmt.Errorf("the answer of %s is larger than %d MB; ask for less", s.Name, tooLarge.Limit/1_000_000)
	}
	if errors.Is(err, errOdd) || errors.Is(err, errShort) {
		return s.unreadable(err)
	}
	if err != nil {
		return rest.Lost(ctx, s.Name, err)
	}
	return nil
}

func (s *Server) unreadable(err error) error {
	return fmt.Errorf("%s gave an answer that cannot be read: %w", s.Name, err)
}
