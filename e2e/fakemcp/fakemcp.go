package fakemcp

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

type Tool struct {
	Name         string          `json:"name"`
	Description  string          `json:"description,omitempty"`
	InputSchema  json.RawMessage `json:"inputSchema"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	Annotations  map[string]any  `json:"annotations,omitempty"`
	Execution    map[string]any  `json:"execution,omitempty"`
}

type Call struct {
	Tool      string
	Arguments map[string]any
}

type Answer struct {
	Status  int
	Wait    string
	Code    int
	Message string
	Data    any
	Failed  bool
	Content []map[string]any
	Result  any
}

func Text(parts ...string) Answer {
	var a Answer
	for _, p := range parts {
		a.Content = append(a.Content, map[string]any{"type": "text", "text": p})
	}
	return a
}

func Failed(text string) Answer {
	a := Text(text)
	a.Failed = true
	return a
}

type Server struct {
	Version string
	Stream  bool
	Asks    bool
	Page    int
	Answer  func(c Call) Answer

	mu       sync.Mutex
	token    string
	tools    []Tool
	refusal  Answer
	sessions map[string]bool
	opened   int
	seen     []string
	calls    []Call
	replies  chan string
	asked    []string
}

func New(token string, tools ...Tool) *Server {
	return &Server{token: token, tools: tools, Page: 2, sessions: map[string]bool{}, replies: make(chan string, 1), Answer: func(c Call) Answer { return Text(c.Tool + " answered") }}
}

func (s *Server) SetTools(tools ...Tool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tools = tools
}

func (s *Server) SetToken(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.token = token
}

func (s *Server) Refuse(a Answer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refusal = a
}

func (s *Server) EndSessions() {
	s.mu.Lock()
	defer s.mu.Unlock()
	clear(s.sessions)
}

func (s *Server) Opened() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.opened
}

func (s *Server) Seen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.seen...)
}

func (s *Server) Replies() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.asked...)
}

func (s *Server) Calls() []Call {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Call(nil), s.calls...)
}

type request struct {
	gone   <-chan struct{}
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params struct {
		ProtocolVersion string         `json:"protocolVersion"`
		Cursor          string         `json:"cursor"`
		Name            string         `json:"name"`
		Arguments       map[string]any `json:"arguments"`
	} `json:"params"`
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var q request
	json.Unmarshal(raw, &q)
	q.gone = r.Context().Done()
	s.mu.Lock()
	s.seen = append(s.seen, fmt.Sprintf("%s https://%s%s %s", r.Method, r.Host, r.RequestURI, q.Method))
	refusal, open, version, token := s.refusal, s.sessions[r.Header.Get("Mcp-Session-Id")], s.Version, s.token
	s.mu.Unlock()
	accept := r.Header.Get("Accept")
	switch {
	case r.Method != http.MethodPost:
		w.WriteHeader(http.StatusMethodNotAllowed)
	case refusal.Status != 0:
		s.reply(w, q, refusal)
	case r.Header.Get("Authorization") != "Bearer "+token:
		s.reply(w, q, Answer{Status: http.StatusUnauthorized, Message: "Unauthorized"})
	case !strings.Contains(accept, "application/json") || !strings.Contains(accept, "text/event-stream"):
		s.reply(w, q, Answer{Status: http.StatusNotAcceptable, Message: "Client must accept both application/json and text/event-stream"})
	case q.Method == "initialize":
		s.open(w, q)
	case r.Header.Get("Mcp-Session-Id") == "":
		s.reply(w, q, Answer{Status: http.StatusBadRequest, Code: -32000, Message: "Mcp-Session-Id header is required"})
	case !open:
		s.reply(w, q, Answer{Status: http.StatusNotFound, Code: -32001, Message: "Session not found"})
	case r.Header.Get("Mcp-Protocol-Version") != version:
		s.reply(w, q, Answer{Status: http.StatusBadRequest, Code: -32000, Message: "Unsupported protocol version"})
	case q.ID == nil:
		w.WriteHeader(http.StatusAccepted)
	case q.Method == "":
		w.WriteHeader(http.StatusAccepted)
		s.replies <- string(raw)
	case q.Method == "tools/list":
		s.list(w, q)
	case q.Method == "tools/call":
		s.mu.Lock()
		s.calls = append(s.calls, Call{q.Params.Name, q.Params.Arguments})
		s.mu.Unlock()
		s.reply(w, q, s.Answer(Call{q.Params.Name, q.Params.Arguments}))
	default:
		s.reply(w, q, Answer{Code: -32601, Message: "Method not found"})
	}
}

func (s *Server) open(w http.ResponseWriter, q request) {
	s.mu.Lock()
	s.opened++
	id := "session-" + strconv.Itoa(s.opened)
	s.sessions[id] = true
	if s.Version == "" {
		s.Version = q.Params.ProtocolVersion
	}
	version := s.Version
	s.mu.Unlock()
	w.Header().Set("Mcp-Session-Id", id)
	s.reply(w, q, Answer{Result: map[string]any{
		"protocolVersion": version,
		"capabilities":    map[string]any{"tools": map[string]any{}},
		"serverInfo":      map[string]any{"name": "fake", "version": "1.2.3"},
	}})
}

func (s *Server) list(w http.ResponseWriter, q request) {
	s.mu.Lock()
	from, _ := strconv.Atoi(q.Params.Cursor)
	to := min(from+s.Page, len(s.tools))
	page := map[string]any{"tools": s.tools[from:to]}
	if to < len(s.tools) {
		page["nextCursor"] = strconv.Itoa(to)
	}
	s.mu.Unlock()
	s.reply(w, q, Answer{Result: page})
}

func (s *Server) reply(w http.ResponseWriter, q request, a Answer) {
	message := map[string]any{"jsonrpc": "2.0", "id": q.ID}
	switch {
	case a.Message != "":
		message["error"] = map[string]any{"code": a.Code, "message": a.Message, "data": a.Data}
	case a.Result != nil:
		message["result"] = a.Result
	default:
		message["result"] = map[string]any{"content": a.Content, "isError": a.Failed}
	}
	raw, _ := json.Marshal(message)
	if a.Wait != "" {
		w.Header().Set("Retry-After", a.Wait)
	}
	if !s.Stream || a.Status != 0 {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(max(a.Status, http.StatusOK))
		w.Write(raw)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	io.WriteString(w, ": keep-alive\n\nid: 1\ndata:\n\n")
	io.WriteString(w, "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}\r\n\r\n")
	if s.Asks {
		for id, method := range map[string]string{"1": "ping", "2": "roots/list"} {
			fmt.Fprintf(w, "data: {\"jsonrpc\":\"2.0\",\"id\":%q,\"method\":%q}\n\n", id, method)
			w.(http.Flusher).Flush()
			select {
			case reply := <-s.replies:
				s.mu.Lock()
				s.asked = append(s.asked, reply)
				s.mu.Unlock()
			case <-q.gone:
				return
			}
		}
	}
	head, tail, _ := strings.Cut(string(raw), ",")
	fmt.Fprintf(w, "event: message\nid: 2\ndata: %s,\ndata: %s\n\n", head, tail)
	w.(http.Flusher).Flush()
	<-q.gone
}
