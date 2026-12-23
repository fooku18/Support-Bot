package world

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/mitm"
	"lumi/e2e/patience"
	"lumi/e2e/program"
	"lumi/e2e/rig"
	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
)

const encryptionKey = "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"

type World struct {
	T        testing.TB
	Slack    *fakeslack.Slack
	Model    *fakemodel.Model
	Proxy    *mitm.Proxy
	DB       *db.DB
	Settings *settings.Store
	Env      map[string]string
	Quiet    bool
	bin      string
	people   int
	mu       sync.Mutex
	all      []*Process
}

type Process struct {
	t    testing.TB
	cmd  *exec.Cmd
	out  *safeBuffer
	done chan struct{}
}

type safeBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *safeBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func New(t testing.TB) *World {
	t.Helper()
	bin := program.Build(t)
	proxy, err := mitm.Start("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(proxy.Close)
	w := &World{T: t, Slack: fakeslack.New(), Model: fakemodel.New(1), Proxy: proxy, bin: bin}
	proxy.Handle("slack.com", w.Slack.API())
	proxy.Handle("files.slack.com", w.Slack.Files())
	proxy.Handle("wss-primary.slack.com", w.Slack.Socket())
	proxy.Handle("hooks.slack.com", w.Slack.Hooks())
	proxy.Handle("api.anthropic.com", w.Model.Handler())
	proxy.Handle("api.openai.com", w.Model.OpenAI())
	proxy.Handle("aiplatform.googleapis.com", w.Model.Vertex())
	proxy.Handle("oauth2.googleapis.com", w.Model.SignIn())
	w.Model.Thinks = true
	url := dbtest.URL(t)
	if w.DB, err = db.Open(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.DB.Close)
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, proxy.CA(), 0o600); err != nil {
		t.Fatal(err)
	}
	box, err := secretbox.New(encryptionKey)
	if err != nil {
		t.Fatal(err)
	}
	w.Settings = settings.New(w.DB, box)
	w.Env = map[string]string{
		"PATH": os.Getenv("PATH"), "HOME": t.TempDir(), "TMPDIR": t.TempDir(),
		"DATABASE_URL": url, "ENCRYPTION_KEY": encryptionKey, "SLACK_APP_TOKEN": fakeslack.AppToken,
		"MODEL_CATALOG":     `[{"key":"sonnet","route":"anthropic","model":"claude-sonnet-5-5"},{"key":"opus","route":"anthropic","model":"claude-opus-5-5","label":"Claude Opus 5.5"}]`,
		"MODEL_DEFAULT_KEY": "sonnet", "NATIVE_ANTHROPIC_API_KEY": fakemodel.Key,
		"HTTPS_PROXY": fmt.Sprintf("http://127.0.0.1:%d", proxy.Port()), "SSL_CERT_FILE": ca,
	}
	if err := rig.Pair(t.Context(), w.Settings); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.Connect(t.Context(), w.Settings, slacktool.Kind, "Slack", nil, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.finish)
	return w
}

func (w *World) finish() {
	w.mu.Lock()
	all := w.all
	w.mu.Unlock()
	if broken := w.Model.Violations(); len(broken) > 0 {
		w.T.Errorf("the provider found requests invalid: %v", broken)
	}
	for _, p := range all {
		p.end(syscall.SIGTERM)
		out := p.out.String()
		if strings.Contains(out, "DATA RACE") || strings.Contains(out, "panic:") {
			w.T.Errorf("the process raced or panicked:\n%s", out)
		} else if w.T.Failed() && !w.Quiet {
			w.T.Logf("log of the process:\n%s\nrefused by the proxy: %v", out, w.Proxy.Refused())
		}
	}
}

func (w *World) Channel(name string) (channel, user string) {
	w.T.Helper()
	w.mu.Lock()
	w.people++
	n := w.people
	w.mu.Unlock()
	channel, user = fmt.Sprintf("C0E2EC%04d", n), fmt.Sprintf("U0E2EP%04d", n)
	w.Slack.AddUser(fakeslack.User{ID: user, Name: "person " + name})
	w.Slack.AddChannel(fakeslack.Channel{ID: channel, Name: name, Members: []string{fakeslack.BotUser, user}})
	if err := rig.TurnOn(w.T.Context(), w.Settings, channel, name); err != nil {
		w.T.Fatal(err)
	}
	return channel, user
}

func (w *World) Launch() *Process {
	w.T.Helper()
	p := launch(w.T, exec.Command(w.bin, "serve"), w.Env)
	w.mu.Lock()
	w.all = append(w.all, p)
	w.mu.Unlock()
	return p
}

func launch(t testing.TB, cmd *exec.Cmd, env map[string]string) *Process {
	t.Helper()
	p := &Process{t: t, cmd: cmd, out: &safeBuffer{}, done: make(chan struct{})}
	p.cmd.Env = append(p.cmd.Env, "LISTEN=127.0.0.1:0")
	for k, v := range env {
		p.cmd.Env = append(p.cmd.Env, k+"="+v)
	}
	p.cmd.Stdout, p.cmd.Stderr = p.out, p.out
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		p.cmd.Wait()
		close(p.done)
	}()
	return p
}

func (w *World) Start() *Process {
	w.T.Helper()
	rig.Eventually(w.T, "the end of the connections of servers that are gone", func() bool { return w.Slack.Connections() <= w.alive() })
	p := w.Launch()
	p.Until("the Slack connection", func() bool { return w.Slack.Connected() })
	return p
}

func (w *World) alive() (n int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, p := range w.all {
		select {
		case <-p.done:
		default:
			n++
		}
	}
	return n
}

func (p *Process) Until(what string, ok func() bool) {
	p.t.Helper()
	p.await(what, func() bool {
		if ok() {
			return true
		}
		select {
		case <-p.done:
			p.t.Fatalf("the process ended before %s:\n%s", what, p.out)
		default:
		}
		return false
	})
}

func (p *Process) await(what string, ok func() bool) {
	p.t.Helper()
	deadline := time.Now().Add(patience.For(90 * time.Second))
	for !ok() {
		if time.Now().After(deadline) {
			p.t.Fatalf("waited in vain for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (p *Process) end(signal os.Signal) {
	p.cmd.Process.Signal(signal)
	select {
	case <-p.done:
	case <-time.After(patience.For(30 * time.Second)):
		p.t.Errorf("the process did not end after %v", signal)
		p.cmd.Process.Kill()
		<-p.done
	}
}

func (p *Process) Stop() { p.end(syscall.SIGTERM) }

func (p *Process) Kill() { p.end(syscall.SIGKILL) }

func (p *Process) Dump() string {
	before := len(p.Log())
	p.end(syscall.SIGQUIT)
	return p.Log()[before:]
}

func (p *Process) Running() bool {
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

func (p *Process) Log() string { return p.out.String() }

func (w *World) Processes() []*Process {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.all)
}

func (p *Process) Address() string {
	address := ""
	for line := range strings.Lines(p.out.String()) {
		if _, rest, ok := strings.Cut(line, `"address":"`); ok {
			address, _, _ = strings.Cut(rest, `"`)
		}
	}
	return address
}

func (p *Process) URL(path string) string { return "http://" + p.Address() + path }

func (p *Process) Get(path string) (int, error) {
	status, _, err := p.Read(path)
	return status, err
}

func (p *Process) Read(path string) (int, string, error) {
	res, err := http.Get(p.URL(path))
	if err != nil {
		return 0, "", err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return res.StatusCode, string(body), err
}

func (w *World) Say(channel, user, thread, text string) string {
	return w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: thread, Text: "<@" + fakeslack.BotUser + "> " + text})
}

func (w *World) Asked(prompt string) bool {
	return slices.ContainsFunc(w.Model.Requests(), func(r fakemodel.Request) bool { return strings.Contains(r.AllText(), prompt) })
}

func (w *World) Answers(channel, thread string) []fakeslack.Message {
	var out []fakeslack.Message
	for _, m := range w.Slack.Thread(channel, thread) {
		if m.FromApp() && !m.Deleted && m.MetadataType() == "lumi_answer" {
			out = append(out, m)
		}
	}
	return out
}

func (w *World) Await(channel, thread string, count int) []fakeslack.Message {
	w.T.Helper()
	deadline := time.Now().Add(patience.For(90 * time.Second))
	for {
		if got := w.Answers(channel, thread); len(got) >= count {
			return got
		}
		if time.Now().After(deadline) {
			w.T.Fatalf("waited in vain for %d answers in the thread, got %d", count, len(w.Answers(channel, thread)))
		}
		select {
		case <-w.Slack.Changed():
		case <-time.After(100 * time.Millisecond):
		}
	}
}
