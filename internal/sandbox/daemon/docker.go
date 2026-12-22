//go:build linux

package daemon

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	publicSocket   = "/var/run/docker.sock"
	engineSocket   = "/run/lumi/dockerd.sock"
	engineConfig   = "/etc/docker/daemon.json"
	givenCerts     = "/etc/sandbox/certs.d"
	usedCerts      = "/etc/docker/certs.d"
	cgroups        = "/sys/fs/cgroup"
	longestStart   = 90 * time.Second
	enginePatience = 15 * time.Second
	withoutPivot   = `{"runtimes": {"runc-compat": {"runtimeType": "io.containerd.runc.v2", "options": {"NoPivotRoot": true, "NoNewKeyring": true}}}, "default-runtime": "runc-compat"}`
)

type engine struct {
	socket string
	binary string
	data   string
	ctx    context.Context
	mu     sync.Mutex
	proc   *exec.Cmd
	ended  chan struct{}
	said   *lastWords
}

type lastWords struct {
	mu   sync.Mutex
	text []byte
}

func (l *lastWords) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text = append(l.text, p...)
	if extra := len(l.text) - 4000; extra > 0 {
		l.text = append([]byte(nil), l.text[extra:]...)
	}
	return len(p), nil
}

func (l *lastWords) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return string(bytes.TrimSpace(l.text))
}

func (d *Daemon) installDocker() error {
	binary, err := exec.LookPath("dockerd")
	if err != nil || os.Getenv("SANDBOX_DOCKER") == "off" {
		return nil
	}
	d.engine = engine{socket: publicSocket, binary: binary, data: d.hidden("docker")}
	for _, name := range []string{"docker", "docker-compose"} {
		at := d.hidden("bin", name)
		os.Remove(at)
		if err := os.Symlink(d.self, at); err != nil {
			return err
		}
	}
	if _, err := os.Stat(givenCerts); err == nil {
		os.MkdirAll(filepath.Dir(usedCerts), 0o755)
		if err := os.Symlink(givenCerts, usedCerts); err != nil && !errors.Is(err, os.ErrExist) {
			return fmt.Errorf("trust the certificate of the private registry: %w", err)
		}
	}
	return d.clientConfig()
}

func (d *Daemon) clientConfig() error {
	dir := filepath.Join(d.home(), ".docker")
	proxies := map[string]string{}
	for name, key := range map[string]string{"HTTP_PROXY": "httpProxy", "HTTPS_PROXY": "httpsProxy", "NO_PROXY": "noProxy"} {
		if value := or(os.Getenv(name), os.Getenv(strings.ToLower(name))); value != "" {
			proxies[key] = value
		}
	}
	raw, err := json.Marshal(map[string]any{"proxies": map[string]any{"default": proxies}})
	if err != nil {
		return err
	}
	file := filepath.Join(dir, "config.json")
	return errors.Join(os.MkdirAll(dir, 0o755), os.WriteFile(file, raw, 0o600), os.Chown(dir, d.worker, d.worker), os.Chown(file, d.worker, d.worker))
}

func (d *Daemon) serveDocker(ctx context.Context) (stop func(), err error) {
	if d.engine.binary == "" {
		return func() {}, nil
	}
	os.Remove(publicSocket)
	if err := errors.Join(os.MkdirAll(filepath.Dir(publicSocket), 0o755), os.MkdirAll(filepath.Dir(engineSocket), 0o700)); err != nil {
		return nil, err
	}
	listener, err := net.Listen("unix", publicSocket)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(publicSocket, 0o666); err != nil {
		return nil, err
	}
	d.engine.ctx = ctx
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go d.pass(conn.(*net.UnixConn))
		}
	}()
	return func() { listener.Close(); d.engine.stop() }, nil
}

func (d *Daemon) pass(from *net.UnixConn) {
	defer from.Close()
	if err := d.engine.start(d.env, d.log.Info); err != nil {
		http.ReadRequest(bufio.NewReader(from))
		body, _ := json.Marshal(map[string]string{"message": "Docker does not start in this sandbox: " + err.Error()})
		fmt.Fprintf(from, "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(body), body)
		return
	}
	conn, err := net.Dial("unix", engineSocket)
	if err != nil {
		return
	}
	to := conn.(*net.UnixConn)
	defer to.Close()
	done := make(chan struct{})
	go func() {
		io.Copy(to, from)
		to.CloseWrite()
		close(done)
	}()
	io.Copy(from, to)
	from.CloseWrite()
	<-done
}

func (e *engine) start(env []string, log func(string, ...any)) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.proc != nil {
		select {
		case <-e.ended:
			log("dockerd ended", "output", e.said.String())
		default:
			return nil
		}
	}
	if os.Getenv("SANDBOX_RUNC") == "1" {
		if err := nestInRunc(); err != nil {
			return err
		}
	}
	os.Remove(engineSocket)
	began := time.Now()
	proc := exec.Command(e.binary, "--iptables=false", "--ip6tables=false", "--data-root", e.data, "--host", "unix://"+engineSocket)
	said := &lastWords{}
	proc.Stdout, proc.Stderr = said, said
	for _, pair := range env {
		if !strings.HasPrefix(pair, "DOCKER_HOST=") && !strings.HasPrefix(pair, "TMPDIR=") {
			proc.Env = append(proc.Env, pair)
		}
	}
	proc.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := proc.Start(); err != nil {
		return err
	}
	ended := make(chan struct{})
	go func() {
		proc.Wait()
		close(ended)
	}()
	for {
		if conn, err := net.Dial("unix", engineSocket); err == nil {
			conn.Close()
			e.proc, e.ended, e.said = proc, ended, said
			log("dockerd started", "ms", time.Since(began).Milliseconds())
			return nil
		}
		select {
		case <-ended:
			return errors.New(or(said.String(), "dockerd ended without a word"))
		case <-e.ctx.Done():
			return e.ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
		if time.Since(began) > longestStart {
			proc.Process.Kill()
			return fmt.Errorf("it was not ready after %s: %s", longestStart, said)
		}
	}
}

func (e *engine) stop() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.proc == nil {
		return
	}
	e.proc.Process.Signal(syscall.SIGTERM)
	select {
	case <-e.ended:
	case <-time.After(enginePatience):
		e.proc.Process.Kill()
	}
}

func nestInRunc() error {
	raw, err := os.ReadFile("/proc/self/mounts")
	if err != nil {
		return err
	}
	for line := range strings.Lines(string(raw)) {
		f := strings.Fields(line)
		if len(f) < 4 || f[1] != cgroups || f[2] != "cgroup2" || f[3] != "ro" && !strings.HasPrefix(f[3], "ro,") {
			continue
		}
		if err := syscall.Mount("", cgroups, "", syscall.MS_REMOUNT|syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, ""); err != nil {
			return fmt.Errorf("make the cgroups of the sandbox writable: %w", err)
		}
		if err := splitCgroups(); err != nil {
			return err
		}
		break
	}
	if _, err := os.Stat(engineConfig); err == nil {
		return nil
	}
	return errors.Join(os.MkdirAll(filepath.Dir(engineConfig), 0o755), os.WriteFile(engineConfig, []byte(withoutPivot), 0o644))
}

func splitCgroups() error {
	leaf := filepath.Join(cgroups, "init")
	if err := os.MkdirAll(leaf, 0o755); err != nil {
		return err
	}
	for range 5 {
		raw, err := os.ReadFile(filepath.Join(cgroups, "cgroup.procs"))
		if err != nil {
			return err
		}
		if len(bytes.TrimSpace(raw)) == 0 {
			break
		}
		for pid := range strings.FieldsSeq(string(raw)) {
			os.WriteFile(filepath.Join(leaf, "cgroup.procs"), []byte(pid), 0)
		}
	}
	raw, err := os.ReadFile(filepath.Join(cgroups, "cgroup.controllers"))
	for controller := range strings.FieldsSeq(string(raw)) {
		os.WriteFile(filepath.Join(cgroups, "cgroup.subtree_control"), []byte("+"+controller), 0)
	}
	return err
}
