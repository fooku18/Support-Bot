//go:build linux

package boxes

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"

	_ "lumi/cmd/lumi/inside"
	"lumi/e2e/compiled"
	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

var Program = compiled.Once("e2e/boxes/sandbox")

type Processes struct {
	T      testing.TB
	Env    []string
	Parent string
	binary string
	mu     sync.Mutex
	all    map[string]*Process
	Made   []box.Spec
	Caches map[string]bool
	Broken error
	Stuck  string
	Dies   func() bool
}

type Process struct {
	Root    string
	Address string
	cmd     *exec.Cmd
	ended   chan struct{}
}

func New(t testing.TB) *Processes {
	t.Helper()
	return Of(t, Program(t))
}

func Of(t testing.TB, binary string) *Processes {
	t.Helper()
	p := &Processes{T: t, binary: binary, Parent: "/tmp", all: map[string]*Process{}, Caches: map[string]bool{}}
	t.Cleanup(func() {
		for _, name := range p.names() {
			p.Delete(context.Background(), name)
		}
	})
	return p
}

func (p *Processes) names() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Sorted(maps.Keys(p.all))
}

func (p *Processes) Create(_ context.Context, s box.Spec) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.Broken != nil {
		return p.Broken
	}
	if p.all[s.Name] != nil {
		return nil
	}
	if err := p.launch(s.Name, s.KeyHash(), s.Cache, "127.0.0.1:0"); err != nil {
		return err
	}
	p.Made = append(p.Made, s)
	return nil
}

func (p *Processes) launch(name, keyHash, volume, listen string) error {
	root, err := os.MkdirTemp(p.Parent, "sandbox-")
	if err != nil {
		return err
	}
	cache := ""
	if volume != "" {
		cache = filepath.Join(p.Parent, volume)
		if err := os.MkdirAll(cache, 0o755); err != nil {
			return err
		}
		p.Caches[volume] = true
	}
	cmd := exec.Command(p.binary, "sandbox")
	cmd.Env = append([]string{
		"PATH=" + os.Getenv("PATH"), sandbox.KeyHash + "=" + keyHash, "SANDBOX_ROOT=" + root, "SANDBOX_LISTEN=" + listen, "SANDBOX_CACHE=" + cache, "SANDBOX_DOCKER=off", "GORACE=atexit_sleep_ms=0",
	}, p.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	log, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	one := &Process{Root: root, cmd: cmd, ended: make(chan struct{})}
	address := make(chan string, 1)
	go func() {
		defer close(one.ended)
		for lines := bufio.NewScanner(log); lines.Scan(); {
			var line struct{ Msg, Address string }
			if json.Unmarshal(lines.Bytes(), &line) == nil && line.Msg == "listening" {
				address <- line.Address
			} else {
				p.T.Log("sandbox:", lines.Text())
			}
			if strings.Contains(lines.Text(), "DATA RACE") {
				p.T.Error("the sandbox daemon raced")
			}
		}
		cmd.Wait()
	}()
	select {
	case one.Address = <-address:
	case <-one.ended:
		return errors.New("the sandbox daemon ended at once")
	}
	p.all[name] = one
	return nil
}

func (p *Processes) Get(name string) *Process {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.all[name]
}

func (p *Processes) Look(_ context.Context, name string) (box.Found, error) {
	one := p.Get(name)
	if one == nil {
		return box.Found{Reason: "it does not exist"}, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.Stuck != "" {
		return box.Found{State: box.Starting, Reason: p.Stuck}, nil
	}
	select {
	case <-one.ended:
		return box.Found{Reason: "its daemon ended"}, nil
	default:
		return box.Found{State: box.Running, Address: "http://" + one.Address}, nil
	}
}

func (p *Processes) List(context.Context) ([]string, error) { return p.names(), nil }

func (one *Process) Kill() {
	one.cmd.Process.Kill()
	<-one.ended
}

func (p *Processes) Delete(_ context.Context, name string) error {
	p.mu.Lock()
	one := p.all[name]
	delete(p.all, name)
	p.mu.Unlock()
	if one == nil {
		return nil
	}
	one.cmd.Process.Signal(syscall.SIGTERM)
	<-one.ended
	return os.RemoveAll(one.Root)
}

func (p *Processes) DropCache(_ context.Context, name string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.Caches, name)
	return os.RemoveAll(filepath.Join(p.Parent, name))
}

func (one *Process) Pid() int { return one.cmd.Process.Pid }
