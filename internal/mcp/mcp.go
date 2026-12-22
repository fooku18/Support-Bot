package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
)

var ErrVersion = errors.New("a version of MCP the bot does not know")

var spoken = []string{"2025-11-25", preferred, "2025-03-26", "2024-11-05"}

type Server struct {
	HTTP  *http.Client
	Name  string
	URL   string
	Token func(ctx context.Context) (string, error)

	calls   atomic.Int64
	mu      sync.Mutex
	session *session
}

type session struct{ id, version string }

type Error struct {
	Service string `json:"-"`
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *Error) Error() string { return e.Service + " refused the call: " + e.Message }

type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Annotations struct {
		ReadOnlyHint    *bool `json:"readOnlyHint"`
		DestructiveHint *bool `json:"destructiveHint"`
	} `json:"annotations"`
}

type Result struct {
	Text  string
	Error bool
}

func (s *Server) Tools(ctx context.Context) ([]Tool, error) {
	var all []Tool
	cursor := ""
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
			var t Tool
			if json.Unmarshal(raw, &t) == nil && t.Name != "" {
				all = append(all, t)
			}
		}
		if cursor = page.NextCursor; cursor == "" && len(all) <= mostTools {
			return all, nil
		}
	}
	return nil, fmt.Errorf("%s lists more than %d tools or %d pages of them", s.Name, mostTools, mostPages)
}

func (s *Server) Call(ctx context.Context, name string, arguments json.RawMessage) (Result, error) {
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
	if err := s.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments}, &answer); err != nil {
		return Result{}, err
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
	for renewed := false; ; renewed = true {
		at, err := s.open(ctx)
		if err != nil {
			return err
		}
		_, err = s.send(ctx, at, method, params, into)
		status := rest.Status(err)
		if status != 0 && status != http.StatusTooManyRequests {
			s.forget(at)
		}
		ended := at.id != "" && (status == http.StatusNotFound || status == http.StatusBadRequest)
		if !ended || renewed {
			return err
		}
	}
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
		return nil, fmt.Errorf("%s speaks %w: %.20q; the bot speaks %s", s.Name, ErrVersion, answer.ProtocolVersion, strings.Join(spoken, ", "))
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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL, bytes.NewReader(body))
	if err != nil || req.URL.Scheme != "https" {
		return nil, nil, fmt.Errorf("the address of %s must begin with https://", s.Name)
	}
	token, err := s.Token(ctx)
	if err != nil {
		return nil, nil, err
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
		return nil, nil, rest.Lost(ctx, s.Name, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, nil, rest.Failure(s.Name, res)
	}
	if id == 0 {
		return res.Header, nil, nil
	}
	result, err := answer(res, id)
	return res.Header, result, s.explain(ctx, err)
}

func (s *Server) explain(ctx context.Context, err error) error {
	if refused, ok := errors.AsType[*Error](err); ok {
		refused.Service = s.Name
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
