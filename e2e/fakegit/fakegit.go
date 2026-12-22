package fakegit

import (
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
	T       testing.TB
	URL     string
	dir     string
	mu      sync.Mutex
	refuses bool
	Fetches int
}

func New(t testing.TB) *Server {
	t.Helper()
	s := &Server{T: t, dir: t.TempDir()}
	where, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Fatal(err)
	}
	backend := &cgi.Handler{
		Path: filepath.Join(strings.TrimSpace(string(where)), "git-http-backend"),
		Env:  []string{"GIT_PROJECT_ROOT=" + s.dir, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=*"},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, _ := r.BasicAuth()
		s.mu.Lock()
		allowed := user == User && password == Password && !s.refuses
		if strings.HasSuffix(r.URL.Path, "/git-upload-pack") {
			s.Fetches++
		}
		s.mu.Unlock()
		if !allowed {
			w.Header().Set("WWW-Authenticate", "Basic")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		backend.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	s.URL = server.URL
	return s
}

func (s *Server) Refuse(all bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refuses = all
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

func (s *Server) Project(path string, files map[string]string) (commit string) {
	s.T.Helper()
	bare := filepath.Join(s.dir, path+".git")
	if err := os.MkdirAll(bare, 0o755); err != nil {
		s.T.Fatal(err)
	}
	s.Run(bare, "git init -q --bare -b main . && git config uploadpack.allowAnySHA1InWant true")
	return s.Commit(path, "main", files)
}

func (s *Server) Commit(path, branch string, files map[string]string) (commit string) {
	s.T.Helper()
	work := s.T.TempDir()
	s.Run(work, "git clone -q '"+filepath.Join(s.dir, path+".git")+"' . 2>/dev/null; git checkout -q "+branch+" 2>/dev/null || git checkout -q -b "+branch)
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
