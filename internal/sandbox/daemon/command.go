//go:build linux

package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"lumi/internal/sandbox"
)

const (
	keptOutput   = 1 << 20
	mostRunning  = 50
	mostOutputs  = 50
	stopPatience = 10 * time.Second
)

type commands struct {
	mu      sync.Mutex
	known   map[string]*command
	ended   []*command
	counter int
}

type command struct {
	id, name string
	started  time.Time
	proc     *exec.Cmd
	done     chan struct{}
	mu       sync.Mutex
	output   []byte
	before   int64
	unread   int64
	last     map[string][2]int64
	result   sandbox.Command
}

func (c *command) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.output = append(c.output, p...)
	if extra := len(c.output) - keptOutput; extra > keptOutput {
		c.drop(extra)
	}
	return len(p), nil
}

func (c *command) drop(n int) {
	c.output = append([]byte(nil), c.output[n:]...)
	c.before += int64(n)
}

func (c *command) state(from, to int64) sandbox.Command {
	out := c.result
	select {
	case <-c.done:
	default:
		out.Running, out.Took = true, time.Since(c.started)
	}
	out.Name = c.name
	from = max(from, c.before)
	out.Before = from
	out.Output = append([]byte{}, c.output[from-c.before:max(from, to)-c.before]...)
	return out
}

func (c *command) tail(last int) sandbox.Command {
	c.mu.Lock()
	defer c.mu.Unlock()
	end := c.before + int64(len(c.output))
	return c.state(end-int64(min(last, sandbox.MostOutput)), end)
}

func (c *command) news(call string) sandbox.Command {
	c.mu.Lock()
	defer c.mu.Unlock()
	piece, again := c.last[call]
	lost := c.unread < c.before
	if !again {
		end := c.before + int64(len(c.output))
		piece = [2]int64{max(c.unread, end-sandbox.MostOutput), end}
		if c.last == nil {
			c.last = map[string][2]int64{}
		}
		c.last[call], c.unread = piece, end
	}
	out := c.state(piece[0], piece[1])
	out.Dropped = lost
	return out
}

func (c *commands) find(id string) *command {
	c.mu.Lock()
	defer c.mu.Unlock()
	if found := c.known[id]; found != nil {
		return found
	}
	for _, one := range c.known {
		if one.name == id {
			return one
		}
	}
	return nil
}

func (d *Daemon) start(_ context.Context, in sandbox.Start) (sandbox.Command, error) {
	if c := d.commands.find(in.ID); c != nil {
		return c.tail(0), nil
	}
	dir, err := d.directory(in.Dir)
	if err != nil {
		return sandbox.Command{}, err
	}
	d.commands.mu.Lock()
	defer d.commands.mu.Unlock()
	if d.commands.known == nil {
		d.commands.known = map[string]*command{}
	}
	if c := d.commands.known[in.ID]; c != nil {
		return c.tail(0), nil
	}
	if running := len(d.commands.known) - len(d.commands.ended); running >= mostRunning {
		return sandbox.Command{}, fail(sandbox.Refused, "%d processes run already; stop one that is no longer needed", running)
	}
	c := &command{id: in.ID, started: time.Now(), done: make(chan struct{})}
	if in.Background {
		d.commands.counter++
		c.name = "p" + strconv.Itoa(d.commands.counter)
	}
	if err := d.launch(c, dir, in); err != nil {
		return sandbox.Command{}, err
	}
	d.commands.known[in.ID] = c
	return c.tail(0), nil
}

type verdict struct {
	Exit   int    `json:"exit"`
	Signal string `json:"signal"`
}

func (d *Daemon) launch(c *command, dir string, in sandbox.Start) error {
	report, reports, err := os.Pipe()
	if err != nil {
		return err
	}
	c.proc = exec.Command(d.self, "sandbox-run", strconv.Itoa(d.worker), "/bin/bash", "-c", in.Text)
	c.proc.Dir, c.proc.Env, c.proc.Stdout, c.proc.Stderr, c.proc.ExtraFiles = dir, d.env, c, c, []*os.File{reports}
	c.proc.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	c.proc.WaitDelay = 5 * time.Second
	err = c.proc.Start()
	reports.Close()
	if err != nil {
		report.Close()
		return fmt.Errorf("the command could not be started: %w", err)
	}
	timedOut := make(chan struct{})
	var timer *time.Timer
	if in.Seconds > 0 {
		timer = time.AfterFunc(time.Duration(in.Seconds)*time.Second, func() {
			close(timedOut)
			c.proc.Process.Signal(syscall.SIGTERM)
		})
	}
	go func() {
		defer report.Close()
		raw, _ := io.ReadAll(report)
		c.proc.Wait()
		if timer != nil {
			timer.Stop()
		}
		v := verdict{Exit: -1, Signal: "killed"}
		json.Unmarshal(raw, &v)
		c.mu.Lock()
		c.result = sandbox.Command{Exit: v.Exit, Signal: v.Signal, Stopped: c.result.Stopped, Took: time.Since(c.started)}
		select {
		case <-timedOut:
			c.result.TimedOut = true
		default:
		}
		c.mu.Unlock()
		d.commands.over(c)
		close(c.done)
	}()
	return nil
}

func (c *commands) over(one *command) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ended = append(c.ended, one)
	if old := len(c.ended) - mostOutputs; old > 0 {
		forgotten := c.ended[old-1]
		forgotten.mu.Lock()
		forgotten.drop(len(forgotten.output))
		forgotten.mu.Unlock()
	}
}

func (d *Daemon) follow(ctx context.Context, in sandbox.Follow) (sandbox.Command, error) {
	c := d.commands.find(in.ID)
	if c == nil {
		return sandbox.Command{}, fail(sandbox.NoCommand, "there is no process %q in this sandbox", in.ID)
	}
	if in.Wait > 0 {
		select {
		case <-c.done:
		case <-ctx.Done():
		case <-time.After(min(time.Duration(in.Wait)*time.Second, sandbox.LongestPoll)):
		}
	}
	if in.Unread != "" {
		return c.news(in.Unread), nil
	}
	return c.tail(in.Last), nil
}

func (c *command) end() {
	c.mu.Lock()
	select {
	case <-c.done:
	default:
		c.result.Stopped = true
		c.proc.Process.Signal(syscall.SIGTERM)
	}
	c.mu.Unlock()
	select {
	case <-c.done:
	case <-time.After(stopPatience):
	}
}

func (d *Daemon) stop(_ context.Context, in sandbox.Stop) (sandbox.Command, error) {
	c := d.commands.find(in.ID)
	if c == nil {
		return sandbox.Command{}, fail(sandbox.NoCommand, "there is no process %q in this sandbox", in.ID)
	}
	c.end()
	return c.tail(sandbox.MostOutput), nil
}

func (c *commands) stopWhere(match func(*command) bool) {
	c.mu.Lock()
	var all []*command
	for _, one := range c.known {
		if match(one) {
			all = append(all, one)
		}
	}
	c.mu.Unlock()
	var wait sync.WaitGroup
	for _, one := range all {
		wait.Go(one.end)
	}
	wait.Wait()
}

func (c *commands) stopAll() { c.stopWhere(func(*command) bool { return true }) }

func (d *Daemon) stopRun(_ context.Context, in sandbox.StopRun) (struct{}, error) {
	d.commands.stopWhere(func(c *command) bool { return c.name == "" && strings.HasPrefix(c.id, in.Run+":") })
	return struct{}{}, nil
}

func (d *Daemon) listening(ctx context.Context, in sandbox.Listening) (bool, error) {
	until := time.Now().Add(min(time.Duration(in.Wait)*time.Second, sandbox.LongestPoll))
	for {
		conn, err := net.DialTimeout("tcp", net.JoinHostPort("localhost", strconv.Itoa(in.Port)), time.Second)
		if err == nil {
			conn.Close()
			return true, nil
		}
		if time.Now().After(until) || ctx.Err() != nil {
			return false, nil
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (d *Daemon) directory(path string) (string, error) {
	if path == "" {
		return d.home(), nil
	}
	c, rel, err := d.locate(path)
	if err != nil {
		return "", err
	}
	info, err := c.files.Stat(rel)
	if err != nil {
		return "", said(err, path)
	}
	if !info.IsDir() {
		return "", fail(sandbox.Invalid, "%s is not a directory", path)
	}
	return filepath.Join(c.dir, rel), nil
}
