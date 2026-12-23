package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/mitm"
	"lumi/e2e/rig"
	"lumi/internal/db"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
)

const (
	channel  = "C0E2EC0001"
	person   = "U0E2EP0001"
	patience = 2 * time.Minute
)

const besides = `services:
  postgres:
    ports: ['127.0.0.1:%d:5432']
    networks: [default]
  lumi:
    volumes: ['./ca.pem:/ca.pem:ro']
    extra_hosts: ['host.docker.internal:host-gateway']
`

func main() {
	if len(os.Args) > 2 {
		fmt.Fprintln(os.Stderr, "go run ./e2e/stack [image]   start the Compose stack of deploy/ with this image, or one built from here, and the fakes, try it, remove it")
		os.Exit(2)
	}
	var err error
	if ctx := context.Background(); len(os.Args) == 2 {
		err = try(ctx, os.Args[1])
	} else {
		err = built(ctx)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func built(ctx context.Context) error {
	image, start := "lumi-stack:"+strings.ToLower(rand.Text()[:8]), time.Now()
	if out, err := exec.CommandContext(ctx, "docker", "build", "--quiet", "-f", "deploy/Dockerfile", "--target", "lumi", "-t", image, ".").CombinedOutput(); err != nil {
		return fmt.Errorf("docker build: %w\n%s", err, out)
	}
	fmt.Printf("ok   the image of the server (%.1fs)\n", time.Since(start).Seconds())
	return errors.Join(try(ctx, image), exec.CommandContext(ctx, "docker", "image", "rm", image).Run())
}

type stack struct {
	dir, project string
	web, data    int
	slack        *fakeslack.Slack
	model        *fakemodel.Model
	password     string
	key          string
	answers      map[string]int
}

func (s *stack) compose(ctx context.Context, in []byte, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "docker", append([]string{"compose", "-p", s.project, "-f", "compose.yaml", "-f", "besides.yaml"}, args...)...)
	var out, failure bytes.Buffer
	cmd.Dir, cmd.Stdin, cmd.Stdout, cmd.Stderr = s.dir, bytes.NewReader(in), &out, &failure
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("docker compose %s: %w\n%s%s", strings.Join(args, " "), err, &failure, &out)
	}
	return out.Bytes(), nil
}

func try(ctx context.Context, image string) (err error) {
	s := &stack{project: "lumi-stack-" + strings.ToLower(rand.Text()[:8]), slack: fakeslack.New(), model: fakemodel.New(1), password: strings.ToLower(rand.Text()), answers: map[string]int{}}
	proxy, err := s.fakes()
	if err != nil {
		return err
	}
	defer proxy.Close()
	if s.dir, err = os.MkdirTemp("", s.project); err != nil {
		return err
	}
	defer os.RemoveAll(s.dir)
	if err := s.files(image, proxy); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			log, _ := s.compose(ctx, nil, "logs", "--no-color", "--tail", "60")
			err = fmt.Errorf("%w\n%s\nrefused by the proxy: %v", err, log, proxy.Refused())
		}
		_, left := s.compose(ctx, nil, "down", "--volumes", "--remove-orphans", "--timeout", "10")
		err = errors.Join(err, left)
	}()
	for _, step := range []struct {
		name string
		do   func(ctx context.Context) error
	}{
		{"the settings, before anything runs", s.settings},
		{"the first start, from an empty database", s.first},
		{"a question in Slack", s.question},
		{"memory at rest", s.memory},
		{"an administrator from the terminal", s.administrator},
		{"a question on the terminal", s.terminal},
		{"a restart, after which the conversation goes on", s.restart},
		{"a backup, a new database, the backup in it", s.restore},
	} {
		start := time.Now()
		if err := step.do(ctx); err != nil {
			return fmt.Errorf("%s: %w", step.name, err)
		}
		fmt.Printf("ok   %s (%.1fs)\n", step.name, time.Since(start).Seconds())
	}
	return nil
}

func (s *stack) fakes() (*mitm.Proxy, error) {
	address := "0.0.0.0:0"
	if runtime.GOOS != "linux" {
		address = "127.0.0.1:0"
	}
	proxy, err := mitm.Start(address)
	if err != nil {
		return nil, err
	}
	proxy.Handle("slack.com", s.slack.API())
	proxy.Handle("wss-primary.slack.com", s.slack.Socket())
	proxy.Handle("api.anthropic.com", s.model.Handler())
	s.slack.AddUser(fakeslack.User{ID: person, Name: "a colleague"})
	s.slack.AddChannel(fakeslack.Channel{ID: channel, Name: "alerts", Members: []string{fakeslack.BotUser, person}})
	return proxy, nil
}

func (s *stack) files(image string, proxy *mitm.Proxy) error {
	compose, err := os.ReadFile("deploy/compose.yaml")
	if err != nil {
		return err
	}
	raw := make([]byte, 32)
	rand.Read(raw)
	s.key = hex.EncodeToString(raw)
	for _, port := range []*int{&s.web, &s.data} {
		free, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return err
		}
		defer free.Close()
		*port = free.Addr().(*net.TCPAddr).Port
	}
	env := []string{
		"LUMI_IMAGE=" + image, fmt.Sprintf("LUMI_PORT=%d", s.web), "POSTGRES_PASSWORD=" + s.password, "ENCRYPTION_KEY=" + s.key,
		"ADMIN_PUBLIC_URL=https://lumi.example.com", "SLACK_APP_TOKEN=" + fakeslack.AppToken,
		`MODEL_CATALOG='[{"key":"claude","route":"anthropic","model":"claude-sonnet-5-5"}]'`, "MODEL_DEFAULT_KEY=claude", "NATIVE_ANTHROPIC_API_KEY=" + fakemodel.Key,
		fmt.Sprintf("HTTPS_PROXY=http://host.docker.internal:%d", proxy.Port()), "SSL_CERT_FILE=/ca.pem",
	}
	for name, content := range map[string][]byte{
		"compose.yaml": compose, "besides.yaml": fmt.Appendf(nil, besides, s.data), ".env": []byte(strings.Join(env, "\n") + "\n"), "ca.pem": proxy.CA(),
	} {
		if err := os.WriteFile(filepath.Join(s.dir, name), content, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func (s *stack) up(ctx context.Context) error {
	if _, err := s.compose(ctx, nil, "up", "--detach", "--wait", "--wait-timeout", "120"); err != nil {
		return err
	}
	return s.await(ctx, "the Slack connection", s.slack.Connected)
}

func (s *stack) first(ctx context.Context) error {
	if err := s.up(ctx); err != nil {
		return err
	}
	res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/readyz", s.web))
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("/readyz answers %s", res.Status)
	}
	d, err := db.Open(ctx, fmt.Sprintf("postgres://lumi:%s@127.0.0.1:%d/lumi", s.password, s.data))
	if err != nil {
		return err
	}
	defer d.Close()
	box, err := secretbox.New(s.key)
	if err != nil {
		return err
	}
	store := settings.New(d, box)
	return errors.Join(rig.Pair(ctx, store), rig.TurnOn(ctx, store, channel, "alerts"))
}

func (s *stack) settings(ctx context.Context) error {
	_, err := s.compose(ctx, nil, "run", "--rm", "--no-deps", "lumi", "check")
	return err
}

func (s *stack) question(ctx context.Context) error {
	_, err := s.ask(ctx, "", "STUB_REPLY the code is 4711")
	return err
}

func (s *stack) terminal(ctx context.Context) error {
	out, err := s.compose(ctx, nil, "exec", "-T", "lumi", "lumi", "ask", "-channel", channel, "STUB_REPLY from the terminal")
	if err == nil && !strings.Contains(string(out), "# Answer\n\nfrom the terminal") {
		err = fmt.Errorf("lumi ask prints %s", out)
	}
	return err
}

func (s *stack) ask(ctx context.Context, thread, text string) (answer string, err error) {
	sent := s.slack.Send(fakeslack.Draft{User: person, Channel: channel, Thread: thread, Text: "<@" + fakeslack.BotUser + "> " + text})
	if thread == "" {
		thread = sent
	}
	s.answers[thread]++
	err = s.await(ctx, "the answer", func() bool {
		all := s.answered(thread)
		if len(all) >= s.answers[thread] {
			answer = all[len(all)-1]
		}
		return answer != ""
	})
	return answer, err
}

func (s *stack) answered(thread string) []string {
	var out []string
	for _, m := range s.slack.Thread(channel, thread) {
		if m.FromApp() && !m.Deleted && m.MetadataType() == "lumi_answer" {
			out = append(out, m.Plain())
		}
	}
	return out
}

func (s *stack) await(ctx context.Context, what string, ok func() bool) error {
	for end := time.Now().Add(patience); !ok(); time.Sleep(100 * time.Millisecond) {
		if time.Now().After(end) || ctx.Err() != nil {
			return fmt.Errorf("waited in vain for %s", what)
		}
	}
	return nil
}

func (s *stack) memory(ctx context.Context) error {
	for _, service := range []string{"lumi", "postgres"} {
		id, err := s.compose(ctx, nil, "ps", "--quiet", service)
		if err != nil {
			return err
		}
		out, err := exec.CommandContext(ctx, "docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", strings.TrimSpace(string(id))).Output()
		if err != nil {
			return err
		}
		fmt.Printf("     %s uses %s\n", service, strings.TrimSpace(string(out)))
	}
	return nil
}

func (s *stack) administrator(ctx context.Context) error {
	out, err := s.compose(ctx, nil, "exec", "-T", "lumi", "lumi", "admin", "root")
	if err == nil && len(strings.TrimSpace(string(out))) < 12 {
		err = fmt.Errorf("lumi admin prints %q", out)
	}
	return err
}

func (s *stack) thread() string {
	for thread := range s.answers {
		return thread
	}
	return ""
}

func (s *stack) recalls(ctx context.Context) error {
	answer, err := s.ask(ctx, s.thread(), `STUB_RECALL code is \d+`)
	if err == nil && !strings.Contains(answer, "code is 4711") {
		err = fmt.Errorf("the conversation is lost: %s", answer)
	}
	return err
}

func (s *stack) restart(ctx context.Context) error {
	if _, err := s.compose(ctx, nil, "stop", "lumi"); err != nil {
		return err
	}
	return errors.Join(s.up(ctx), s.recalls(ctx))
}

func (s *stack) restore(ctx context.Context) error {
	copied, err := s.compose(ctx, nil, "exec", "-T", "postgres", "pg_dump", "-U", "lumi", "-Fc", "lumi")
	if err != nil {
		return err
	}
	for _, step := range []struct {
		in   []byte
		args []string
	}{
		{nil, []string{"down", "--volumes"}},
		{nil, []string{"up", "--detach", "--wait", "postgres"}},
		{copied, []string{"exec", "-T", "postgres", "pg_restore", "-U", "lumi", "--no-owner", "--exit-on-error", "-d", "lumi"}},
	} {
		if _, err := s.compose(ctx, step.in, step.args...); err != nil {
			return err
		}
	}
	if err := s.up(ctx); err != nil {
		return err
	}
	log, err := s.compose(ctx, nil, "logs", "--no-color", "lumi")
	if err == nil && !bytes.Contains(log, []byte("this database is a restored copy")) {
		err = errors.New("the server takes the restored copy for the database it was")
	}
	if err != nil {
		return err
	}
	if err := s.recalls(ctx); err != nil {
		return err
	}
	if n := len(s.answered(s.thread())); n != s.answers[s.thread()] {
		return fmt.Errorf("%d answers to %d questions", n, s.answers[s.thread()])
	}
	return nil
}
