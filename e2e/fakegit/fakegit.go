package fakegit

import (
	"io"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const (
	User     = "oauth2"
	Password = "synthetic-git-password"
)

type Server struct {
	T        testing.TB
	URL      string
	dir      string
	backend  http.Handler
	mu       sync.Mutex
	refuses  bool
	lost     func(pushed bool) bool
	answer   func(raw []byte) (sent []byte, cut bool)
	Fetches  int
	Pushes   int
	Received int
}

func New(t testing.TB) *Server {
	t.Helper()
	s := &Server{T: t, dir: t.TempDir()}
	where, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Fatal(err)
	}
	s.backend = &cgi.Handler{
		Path: filepath.Join(strings.TrimSpace(string(where)), "git-http-backend"),
		Env:  []string{"GIT_PROJECT_ROOT=" + s.dir, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=*"},
	}
	server := httptest.NewServer(s)
	t.Cleanup(server.Close)
	s.URL = server.URL
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	user, password, _ := r.BasicAuth()
	pushes := strings.HasSuffix(r.URL.Path, "/git-receive-pack") && r.Method == http.MethodPost
	s.mu.Lock()
	allowed := user == User && password == Password && !s.refuses
	lost, change := s.lost, s.answer
	if strings.HasSuffix(r.URL.Path, "/git-upload-pack") {
		s.Fetches++
	}
	if pushes {
		s.Pushes++
		r.Body = &counted{r.Body, s}
	}
	s.mu.Unlock()
	if !allowed {
		w.Header().Set("WWW-Authenticate", "Basic")
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if !pushes || lost == nil && change == nil {
		s.backend.ServeHTTP(w, r)
		return
	}
	if lost != nil && lost(false) {
		panic(http.ErrAbortHandler)
	}
	answer := httptest.NewRecorder()
	s.backend.ServeHTTP(answer, r)
	if lost != nil && lost(true) {
		panic(http.ErrAbortHandler)
	}
	sent, cut := answer.Body.Bytes(), false
	if change != nil {
		sent, cut = change(sent)
	}
	for name, values := range answer.Header() {
		if name != "Content-Length" {
			w.Header()[name] = values
		}
	}
	w.WriteHeader(answer.Code)
	w.Write(sent)
	if cut {
		http.NewResponseController(w).Flush()
		panic(http.ErrAbortHandler)
	}
}

type counted struct {
	io.ReadCloser
	s *Server
}

func (c *counted) Read(p []byte) (int, error) {
	n, err := c.ReadCloser.Read(p)
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	c.s.Received += n
	return n, err
}

func (s *Server) Refuse(all bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refuses = all
}

func (s *Server) SetLost(f func(pushed bool) bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lost = f
}

func (s *Server) SetAnswer(f func(raw []byte) (sent []byte, cut bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answer = f
}

func (s *Server) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.Fetches
}

func (s *Server) Run(dir, text string) string {
	s.T.Helper()
	cmd := exec.Command("bash", "-ec", text)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_AUTHOR_NAME=a", "GIT_AUTHOR_EMAIL=a@example.com", "GIT_COMMITTER_NAME=a", "GIT_COMMITTER_EMAIL=a@example.com")
	out, err := cmd.CombinedOutput()
	if err != nil {
		s.T.Fatalf("%s: %v\n%s", text, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (s *Server) In(path, text string) string {
	s.T.Helper()
	return s.Run(s.bare(path), text)
}

func (s *Server) bare(path string) string { return filepath.Join(s.dir, path+".git") }

func (s *Server) Head(path, branch string) string {
	s.T.Helper()
	return s.In(path, "git rev-parse -q --verify 'refs/heads/"+branch+"' || true")
}

func (s *Server) Move(from, to string) {
	s.T.Helper()
	if err := os.MkdirAll(filepath.Dir(s.bare(to)), 0o755); err != nil {
		s.T.Fatal(err)
	}
	if err := os.Rename(s.bare(from), s.bare(to)); err != nil {
		s.T.Fatal(err)
	}
}

func (s *Server) Project(path string, files map[string]string) (commit string) {
	s.T.Helper()
	bare := s.bare(path)
	if err := os.MkdirAll(bare, 0o755); err != nil {
		s.T.Fatal(err)
	}
	s.Run(bare, "git init -q --bare -b main . && git config uploadpack.allowAnySHA1InWant true && git config http.receivepack true")
	return s.Commit(path, "main", files)
}

func (s *Server) Commit(path, branch string, files map[string]string) (commit string) {
	s.T.Helper()
	work := s.T.TempDir()
	s.Run(work, "git clone -q '"+s.bare(path)+"' . 2>/dev/null; git checkout -q "+branch+" 2>/dev/null || git checkout -q -b "+branch)
	for name, content := range files {
		at := filepath.Join(work, name)
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			s.T.Fatal(err)
		}
		if err := os.WriteFile(at, []byte(content), 0o644); err != nil {
			s.T.Fatal(err)
		}
	}
	return s.Run(work, "git add -A && git commit -q --allow-empty -m 'change "+branch+"' && git push -q origin "+branch+" && git rev-parse HEAD")
}

func (s *Server) Address(path string) string { return s.URL + "/" + path + ".git" }
