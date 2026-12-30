package fakemodel

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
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
	ToolName  string          `json:"tool_name,omitempty"`
	Source    *Source         `json:"source,omitempty"`
	Thinking  string          `json:"thinking,omitempty"`
	Signature string          `json:"signature,omitempty"`
	Pages     []Page          `json:"-"`
	Cites     []Page          `json:"-"`
	Fails     bool            `json:"-"`
}

type Page struct{ URL, Title, Age, Passage string }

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

type ToolName struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Deferred bool   `json:"defer_loading"`
}

type Request struct {
	Model    string          `json:"model"`
	System   json.RawMessage `json:"system"`
	Messages []Message       `json:"messages"`
	Tools    []ToolName      `json:"tools"`
	Stream   bool            `json:"stream"`
	Raw      json.RawMessage `json:"-"`
	At       time.Time       `json:"-"`
	Path     string          `json:"-"`
	Header   http.Header     `json:"-"`
}

type Reply struct {
	Content    []Block
	StopReason string
	Hold       time.Duration
	Gate       string
	Status     int
	RetryAfter int
	Cut        bool
}

type Script func(Request) *Reply

type Model struct {
	Thinks     bool
	mu         sync.Mutex
	paused     chan struct{}
	script     Script
	judge      Script
	requests   []Request
	decisions  []Request
	violations []string
	issued     []time.Time
	failed     map[string]int
	gates      map[string]*gate
	account    account
}

func New() *Model {
	return &Model{failed: map[string]int{}, gates: map[string]*gate{}}
}

func (m *Model) SetScript(s Script) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.script = s
}

func (m *Model) Pause() (resume func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.paused = make(chan struct{})
	return sync.OnceFunc(func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		close(m.paused)
		m.paused = nil
	})
}

func (m *Model) Judge(s Script) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.judge = s
}

func (m *Model) Decisions() []Request {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.decisions)
}

func (m *Model) Requests() []Request {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.requests)
}

func (m *Model) Violations() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.violations)
}

func (m *Model) Watch(t testing.TB) {
	t.Cleanup(func() {
		for _, one := range m.Violations() {
			t.Errorf("the provider refused a request: %s", one)
		}
	})
}

func Text(text string) *Reply {
	return &Reply{Content: []Block{{Type: "text", Text: text}}, StopReason: "end_turn"}
}

func Tool(name string, input any) *Reply {
	raw, err := json.Marshal(input)
	if err != nil {
		panic(err)
	}
	return &Reply{Content: []Block{{Type: "tool_use", ID: "toolu_stub_" + unique(name+string(raw)), Name: name, Input: raw}}, StopReason: "tool_use"}
}

type wire struct {
	read   func(r *http.Request, body []byte) (Request, string)
	check  func(req Request) string
	refuse func(w http.ResponseWriter, status int, kind, text string)
	send   func(w http.ResponseWriter, req Request, reply *Reply, size int)
}

func (m *Model) serve(w http.ResponseWriter, r *http.Request, shape wire) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		return
	}
	req, text := shape.read(r, body)
	req.Raw, req.At, req.Path, req.Header = body, time.Now(), r.URL.Path, r.Header.Clone()
	if text == "" {
		text = shape.check(req)
	}
	if text != "" {
		m.mu.Lock()
		m.violations = append(m.violations, text)
		m.mu.Unlock()
		shape.refuse(w, 400, "invalid_request_error", text)
		return
	}
	reply := m.reply(r.Context(), req)
	if reply == nil || reply.Hold > 0 && !sleep(r.Context(), reply.Hold) || reply.Gate != "" && !m.wait(r.Context(), reply.Gate) {
		return
	}
	if reply.Status != 0 {
		if reply.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(reply.RetryAfter))
		}
		shape.refuse(w, reply.Status, "overloaded_error", "synthetic failure")
		return
	}
	if at := overdue(reply); m.Thinks && at < len(reply.Content) && reply.Content[at].Type != "thinking" {
		thinking := *reply
		thinking.Content = slices.Insert(slices.Clone(reply.Content), at, Block{Type: "thinking"})
		reply = &thinking
	}
	shape.send(w, req, reply, len(body))
}

func (m *Model) reply(ctx context.Context, req Request) *Reply {
	m.mu.Lock()
	script, fallback, paused := m.script, m.respond, m.paused
	if req.decides() {
		m.decisions = append(m.decisions, req)
		script, fallback, paused = m.judge, func(Request) *Reply { return Verdict(true) }, nil
	} else {
		m.requests = append(m.requests, req)
	}
	m.mu.Unlock()
	if paused != nil {
		select {
		case <-ctx.Done():
			return nil
		case <-paused:
		}
	}
	if script != nil {
		if reply := script(req); reply != nil {
			return reply
		}
	}
	return fallback(req)
}

func (r Request) decides() bool {
	return bytes.Contains(r.Raw, []byte(`"enum":["reply","silent"]`))
}

func Verdict(reply bool) *Reply {
	if reply {
		return Text(`{"verdict":"reply"}`)
	}
	return Text(`{"verdict":"silent"}`)
}

func sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func event(w http.ResponseWriter, name string, body any) {
	data, _ := json.Marshal(body)
	text := "data: " + string(data) + "\n\n"
	if name != "" {
		text = "event: " + name + "\n" + text
	}
	io.WriteString(w, text)
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

func keyed(r *http.Request, want string) bool {
	given := r.Header.Get("X-Api-Key") + r.Header.Get("X-Goog-Api-Key") + strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	return given == want
}

func written(reply *Reply) int {
	n := 0
	for _, b := range reply.Content {
		n += len(b.Text) + len(b.Input)
	}
	return tokens(n)
}

func tokens(n int) int { return max(1, (n+3)/4) }

func digest(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])[:12]
}

var made atomic.Int64

func unique(v string) string { return digest(v + strconv.FormatInt(made.Add(1), 10)) }
