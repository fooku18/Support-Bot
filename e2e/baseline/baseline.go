package baseline

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
)

const (
	tag       = "go-baseline"
	postgres  = "postgres@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3"
	public    = "https://settings.example.com"
	catalog   = `[{"key":"sonnet","route":"anthropic","model":"claude-sonnet-5-5","webSearch":true},{"key":"opus","route":"anthropic","model":"claude-opus-5-5","webSearch":true}]`
	storePath = "/var/lib/support-agent-admin"
)

type Stack struct {
	t     testing.TB
	id    string
	dir   string
	admin string
	token string
}

func secret(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func Start(t testing.TB, proxyPort int, ca []byte, modelKey string, src string) *Stack {
	t.Helper()
	s := &Stack{t: t, id: "lumi-baseline-" + secret(4), dir: t.TempDir()}
	write := func(name string, data []byte) string {
		path := filepath.Join(s.dir, name)
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	caFile := write("ca.crt", ca)
	password := write("password", []byte(secret(24)))
	key := write("model-key", []byte(modelKey))
	hba, err := filepath.Abs(filepath.Join(src, "deploy/docker/native-answer-pg-hba.conf"))
	if err != nil {
		t.Fatal(err)
	}
	service, internal, adapterToken, secretToken, runtime := secret(32), secret(32), secret(32), secret(32), secret(32)
	proxy := fmt.Sprintf("http://host.docker.internal:%d", proxyPort)
	s.docker("network", "create", s.id)
	s.docker("volume", "create", s.id+"-socket")
	t.Cleanup(s.stop)
	common := []string{"-e", "NODE_EXTRA_CA_CERTS=/ca.crt", "-v", caFile + ":/ca.crt:ro", "-e", "EGRESS_PROXY_URL=" + proxy, "-e", "ADMIN_INTERNAL_TOKEN=" + internal, "-e", "ADMIN_URL=http://admin:9883", "--add-host", "host.docker.internal:host-gateway"}
	models := []string{"-e", "MODEL_CATALOG=" + catalog, "-e", "MODEL_DEFAULT_KEY=sonnet"}
	agent := append([]string{"-e", "SERVICE_TOKEN=" + service}, models...)
	s.run("native-postgres", []string{"-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-v", s.id + "-socket:/var/run/postgresql", "-v", hba + ":/etc/postgresql/native-answer-pg-hba.conf:ro", "--tmpfs", "/var/lib/postgresql/data"}, postgres, "postgres", "-c", "hba_file=/etc/postgresql/native-answer-pg-hba.conf")
	s.until("postgres", 60*time.Second, func() bool {
		return exec.Command("docker", "exec", s.id+"-native-postgres", "pg_isready", "-U", "postgres").Run() == nil
	})
	time.Sleep(time.Second)
	for _, step := range []string{"provision", "upgrade"} {
		s.docker("run", "--rm", "--network", "none", "-e", "NATIVE_PG_SOCKET=/run/native-postgres", "-e", "NATIVE_PG_PASSWORD_FILE=/run/secrets/native_runtime_password", "-v", password+":/run/secrets/native_runtime_password:ro", "-v", s.id+"-socket:/run/native-postgres", "support-agent/native-answer:"+tag, step)
	}
	s.run("admin", append([]string{"-p", "127.0.0.1:0:9883", "-v", storePath,
		"-e", "ADMIN_PUBLIC_URL=" + public, "-e", "ADMIN_ADAPTER_TOKEN=" + adapterToken, "-e", "ADMIN_SECRET_TOKEN=" + secretToken, "-e", "ADMIN_STORE_KEY=" + secret(32), "-e", "ADMIN_SESSION_KEY=" + secret(32),
		"-e", "SLACK_CLIENT_ID=" + fakeslack.ClientID, "-e", "SLACK_CLIENT_SECRET=" + fakeslack.ClientSecret, "-e", "NODE_USE_ENV_PROXY=1", "-e", "HTTPS_PROXY=" + proxy, "-e", "NO_PROXY=admin,localhost,127.0.0.1"}, append(models, common...)...), "support-agent/admin:"+tag)
	s.admin = "http://" + strings.TrimSpace(s.docker("port", s.id+"-admin", "9883/tcp"))
	s.until("admin", 30*time.Second, func() bool {
		r, err := http.Get(s.admin + "/healthz")
		if err != nil {
			return false
		}
		r.Body.Close()
		return r.StatusCode == 200
	})
	out := strings.Fields(s.docker("exec", s.id+"-admin", "node", "apps/admin/dist/cli.js", "create-api-token", "e2e"))
	s.token = out[len(out)-1]
	s.run("native-cli-runtime", append([]string{"-e", "CLI_RUNTIME_PORT=9877", "-e", "CLI_RUNTIME_TOKEN=" + runtime, "-e", "ADMIN_SECRET_TOKEN=" + secretToken, "-e", "GITLAB_HOSTS=gitlab.example.com", "-e", "CODING_PUBLISH=off", "--tmpfs", "/tmp"}, common...), "support-agent/cli-runtime:"+tag)
	s.run("adapter", append([]string{"-e", "NATIVE_APPLICATION_URL=http://native-answer:9879", "-e", "NATIVE_ADAPTER_PORT=9881", "-e", "SLACK_APP_TOKEN=" + fakeslack.AppToken, "-e", "SLACK_SOCKET_MODE=on", "-e", "ADMIN_ADAPTER_TOKEN=" + adapterToken}, append(agent, common...)...), "support-agent/adapter:"+tag)
	s.run("native-answer", append([]string{"--tmpfs", "/tmp", "-v", password + ":/run/secrets/native_runtime_password:ro", "-v", key + ":/run/secrets/native_anthropic_api_key:ro",
		"-e", "NATIVE_APPLICATION_PORT=9879", "-e", "NATIVE_ADAPTER_URL=http://adapter:9881", "-e", "NATIVE_PG_HOST=native-postgres", "-e", "NATIVE_PG_PASSWORD_FILE=/run/secrets/native_runtime_password",
		"-e", "NATIVE_ANTHROPIC_API_KEY_FILE=/run/secrets/native_anthropic_api_key", "-e", "CLI_RUNTIME_URL=http://native-cli-runtime:9877", "-e", "CLI_RUNTIME_TOKEN=" + runtime, "-e", "SUPPORT_AGENT_INSTANCE=e2e", "-e", "CODING_MODE=off", "-e", "NATIVE_CODING_STORE=/var/lib/native-coding", "-e", "FOLLOWUPS=on"}, append(agent, common...)...), "support-agent/native-answer:"+tag)
	s.until("agent", 90*time.Second, func() bool {
		return exec.Command("docker", "exec", s.id+"-native-answer", "node", "-e", "fetch('http://127.0.0.1:9879/readyz',{headers:{authorization:'Bearer '+process.env.SERVICE_TOKEN}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))").Run() == nil
	})
	return s
}

func (s *Stack) Pair() error {
	var authorize struct {
		URL string `json:"url"`
	}
	if err := s.call("POST", "/api/installations/authorize", map[string]any{}, &authorize); err != nil {
		return err
	}
	link, err := url.Parse(authorize.URL)
	if err != nil {
		return err
	}
	req, _ := http.NewRequest("GET", s.admin+"/slack/oauth/callback?"+url.Values{"code": {fakeslack.OAuthCode}, "state": {link.Query().Get("state")}}.Encode(), nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Host = "settings.example.com"
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, err := client.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	body, _ := io.ReadAll(r.Body)
	if r.StatusCode >= 400 || !strings.Contains(string(body), "installed") {
		return fmt.Errorf("pairing answered %d: %s", r.StatusCode, body)
	}
	return nil
}

func (s *Stack) call(method, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, s.admin+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+s.token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-Proto", "https")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if r.StatusCode >= 300 {
		return fmt.Errorf("%s %s answered %d: %s", method, path, r.StatusCode, data)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (s *Stack) channel(id string) string {
	return "/api/installations/" + fakeslack.TeamID + "/channels/" + id
}

func (s *Stack) fingerprint(channel string) (string, error) {
	var view struct {
		Fingerprint string `json:"fingerprint"`
	}
	err := s.call("GET", s.channel(channel)+"/tools", nil, &view)
	return view.Fingerprint, err
}

func (s *Stack) Enable(channel string, on bool) error {
	return s.settled(s.call("PUT", s.channel(channel), map[string]any{"enabled": on}, nil))
}

func (s *Stack) Model(channel, key string) error {
	fp, err := s.fingerprint(channel)
	if err != nil {
		return err
	}
	body := map[string]any{"key": nil, "fingerprint": fp}
	if key != "" {
		body["key"] = key
	}
	return s.settled(s.call("PUT", s.channel(channel)+"/model", body, nil))
}

func (s *Stack) Prompt(channel, text string) error {
	fp, err := s.fingerprint(channel)
	if err != nil {
		return err
	}
	body := map[string]any{"text": nil, "fingerprint": fp}
	if text != "" {
		body["text"] = text
	}
	return s.settled(s.call("PUT", s.channel(channel)+"/prompt", body, nil))
}

func (s *Stack) Budget(channel, usd string) error {
	body := map[string]any{"monthlyUsd": nil}
	if usd != "" {
		body["monthlyUsd"] = usd
	}
	return s.settled(s.call("PUT", s.channel(channel)+"/budget", body, nil))
}

func (s *Stack) settled(err error) error {
	time.Sleep(6 * time.Second)
	return err
}

func (s *Stack) ModelID(key string) string {
	return map[string]string{"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}[key]
}
func (s *Stack) DefaultModel() string   { return "sonnet" }
func (s *Stack) AlternateModel() string { return "opus" }

func (s *Stack) run(name string, options []string, image string, command ...string) {
	s.t.Helper()
	args := append([]string{"run", "-d", "--name", s.id + "-" + name, "--network", s.id, "--network-alias", name}, options...)
	s.docker(append(append(args, image), command...)...)
}

func (s *Stack) docker(args ...string) string {
	s.t.Helper()
	cmd := exec.Command("docker", args...)
	var out, errs bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errs
	if err := cmd.Run(); err != nil {
		s.t.Fatalf("docker %s: %v\n%s%s", args[0], err, out.String(), errs.String())
	}
	return out.String()
}

func (s *Stack) until(what string, limit time.Duration, ok func() bool) {
	s.t.Helper()
	deadline := time.Now().Add(limit)
	for !ok() {
		if time.Now().After(deadline) {
			s.t.Fatalf("%s did not become ready\n%s", what, s.Logs())
		}
		time.Sleep(500 * time.Millisecond)
	}
}

var services = []string{"native-answer", "adapter", "native-cli-runtime", "admin", "native-postgres"}

func (s *Stack) Logs() string {
	var b strings.Builder
	for _, name := range services {
		out, _ := exec.Command("docker", "logs", "--tail", "60", s.id+"-"+name).CombinedOutput()
		fmt.Fprintf(&b, "== %s\n%s\n", name, out)
	}
	return b.String()
}

func (s *Stack) stop() {
	if s.t.Failed() {
		s.t.Log(s.Logs())
	}
	if os.Getenv("E2E_KEEP") != "" {
		s.t.Log("kept: " + s.id)
		return
	}
	for _, name := range services {
		exec.Command("docker", "rm", "-f", "-v", s.id+"-"+name).Run()
	}
	exec.Command("docker", "volume", "rm", s.id+"-socket").Run()
	exec.Command("docker", "network", "rm", s.id).Run()
}
