package depot

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	baseRef      = "refs/lumi/base"
	workRef      = "refs/lumi/work"
	depth        = "50"
	mostKept     = 12
	largestClone = 4 << 30
	longestClone = 10 * time.Minute
	longestCheck = 2 * time.Minute
)

type Remote struct {
	URL     string
	Login   func(ctx context.Context) (user, password string, err error)
	Lacks   func(ctx context.Context) (reason string)
	Longest time.Duration
}

type Depot struct {
	Dir   string
	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

type Base struct {
	Branch  string
	Commit  string
	Shallow []string
	dir     string
}

var object = regexp.MustCompile(`^[0-9a-f]{40}$`)

func (d *Depot) lock(remote string) (dir string, unlock func()) {
	sum := sha256.Sum256([]byte(remote))
	name := hex.EncodeToString(sum[:12])
	d.mu.Lock()
	if d.locks == nil {
		d.locks = map[string]*sync.Mutex{}
	}
	one := d.locks[name]
	if one == nil {
		one = &sync.Mutex{}
		d.locks[name] = one
	}
	d.mu.Unlock()
	one.Lock()
	return filepath.Join(d.Dir, name), one.Unlock
}

func (d *Depot) Clone(ctx context.Context, r Remote, branch string) (Base, error) {
	dir, unlock := d.lock(r.URL)
	defer unlock()
	if err := d.prepare(ctx, dir); err != nil {
		return Base{}, err
	}
	const fetched = "refs/lumi/fetched"
	if err := fetch(ctx, dir, r, "--depth="+depth, "+refs/heads/"+branch+":"+fetched); err != nil {
		if strings.Contains(err.Error(), "couldn't find remote ref") {
			return Base{}, fmt.Errorf("there is no branch %q in this project", branch)
		}
		return Base{}, err
	}
	commit, err := git(ctx, dir, "rev-parse", "--verify", fetched+"^{commit}")
	if err != nil {
		return Base{}, err
	}
	return d.based(ctx, dir, Base{Branch: branch, Commit: line(commit)})
}

func (d *Depot) Again(ctx context.Context, r Remote, branch, commit string) (Base, error) {
	dir, unlock := d.lock(r.URL)
	defer unlock()
	if err := d.prepare(ctx, dir); err != nil {
		return Base{}, err
	}
	b := Base{Branch: branch, Commit: commit}
	if _, err := git(ctx, dir, "cat-file", "-e", commit+"^{tree}"); err == nil {
		return d.based(ctx, dir, b)
	}
	if err := fetch(ctx, dir, r, "--depth="+depth, commit); err != nil {
		if err := fetch(ctx, dir, r, "--depth=2000", "refs/heads/"+branch); err != nil {
			return Base{}, err
		}
	}
	if _, err := git(ctx, dir, "cat-file", "-e", commit+"^{tree}"); err != nil {
		return Base{}, fmt.Errorf("the commit %s, on which the changes are based, is no longer in the project", commit[:12])
	}
	return d.based(ctx, dir, b)
}

func (d *Depot) prepare(ctx context.Context, dir string) error {
	if _, err := os.Stat(filepath.Join(dir, "HEAD")); err == nil {
		now := time.Now()
		return os.Chtimes(dir, now, now)
	}
	d.tidy()
	return initialize(ctx, dir)
}

func initialize(ctx context.Context, dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_, err := git(ctx, dir, "init", "-q", "--bare", "--template=")
	return err
}

func (d *Depot) tidy() {
	entries, _ := os.ReadDir(d.Dir)
	type kept struct {
		name string
		used time.Time
	}
	var all []kept
	for _, e := range entries {
		if info, err := e.Info(); err == nil {
			all = append(all, kept{e.Name(), info.ModTime()})
		}
	}
	slices.SortFunc(all, func(a, b kept) int { return b.used.Compare(a.used) })
	for _, old := range all[min(len(all), mostKept-1):] {
		d.mu.Lock()
		one := d.locks[old.name]
		d.mu.Unlock()
		if one == nil || one.TryLock() {
			os.RemoveAll(filepath.Join(d.Dir, old.name))
			if one != nil {
				one.Unlock()
			}
		}
	}
}

func (d *Depot) based(ctx context.Context, dir string, b Base) (Base, error) {
	b.dir = dir
	if _, err := git(ctx, dir, "update-ref", baseRef+"-"+b.Commit, b.Commit); err != nil {
		return b, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, "shallow"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return b, err
	}
	b.Shallow = strings.Fields(string(raw))
	return b, nil
}

func (d *Depot) Bundle(ctx context.Context, b Base) (func() (io.ReadCloser, error), func(), error) {
	f, err := os.CreateTemp("", "base-*.bundle")
	if err != nil {
		return nil, nil, err
	}
	f.Close()
	drop := func() { os.Remove(f.Name()) }
	ref := baseRef + "-" + b.Commit
	one := filepath.Join(b.dir, "bundle-"+filepath.Base(f.Name()))
	defer os.RemoveAll(one)
	err = errors.Join(initialize(ctx, one), borrow(one, b))
	if err == nil {
		_, err = git(ctx, one, "update-ref", baseRef, b.Commit)
	}
	if err == nil {
		_, err = git(ctx, one, "bundle", "create", "-q", f.Name(), baseRef)
	}
	if err != nil {
		drop()
		return nil, nil, fmt.Errorf("pack %s: %w", ref, err)
	}
	return func() (io.ReadCloser, error) { return os.Open(f.Name()) }, drop, nil
}

func (d *Depot) Whole(ctx context.Context, r Remote, branch string) (func() (io.ReadCloser, error), func(), error) {
	dir, err := os.MkdirTemp("", "whole-")
	if err != nil {
		return nil, nil, err
	}
	drop := func() { os.RemoveAll(dir) }
	err = initialize(ctx, dir)
	if err == nil {
		err = fetch(ctx, dir, r, "+refs/heads/"+branch+":refs/heads/"+branch, "+refs/tags/*:refs/tags/*")
	}
	file := filepath.Join(dir, "whole.bundle")
	if err == nil {
		_, err = git(ctx, dir, "bundle", "create", "-q", file, "--all")
	}
	if err != nil {
		drop()
		return nil, nil, err
	}
	return func() (io.ReadCloser, error) { return os.Open(file) }, drop, nil
}

func borrow(dir string, b Base) error {
	err := os.WriteFile(filepath.Join(dir, "objects", "info", "alternates"), []byte(filepath.Join(b.dir, "objects")+"\n"), 0o600)
	if errors.Is(err, fs.ErrNotExist) {
		if err = os.MkdirAll(filepath.Join(dir, "objects", "info"), 0o700); err == nil {
			return borrow(dir, b)
		}
	}
	if err == nil && len(b.Shallow) > 0 {
		err = os.WriteFile(filepath.Join(dir, "shallow"), []byte(strings.Join(b.Shallow, "\n")+"\n"), 0o600)
	}
	return err
}

func line(raw []byte) string { return strings.TrimSpace(string(raw)) }

func environment() []string {
	env := []string{"HOME=/nonexistent", "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0"}
	for _, name := range []string{"PATH", "SystemRoot", "TMPDIR", "SSL_CERT_FILE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"} {
		if value := os.Getenv(name); value != "" {
			env = append(env, name+"="+value)
		}
	}
	if ca := os.Getenv("SSL_CERT_FILE"); ca != "" {
		env = append(env, "GIT_SSL_CAINFO="+ca)
	}
	return env
}

var quiet = []string{"-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.bigFileThreshold=1m", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always"}

func command(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append(slices.Clone(quiet), args...)...)
	cmd.Dir, cmd.Env = dir, environment()
	cmd.WaitDelay = 5 * time.Second
	return cmd
}

func git(ctx context.Context, dir string, args ...string) ([]byte, error) {
	return output(command(ctx, dir, args...))
}

const mostSaid = 64 << 20

type capped struct{ text []byte }

func (c *capped) Write(p []byte) (int, error) {
	if len(c.text)+len(p) > mostSaid {
		return 0, fmt.Errorf("it says more than %d MiB", mostSaid>>20)
	}
	c.text = append(c.text, p...)
	return len(p), nil
}

func output(cmd *exec.Cmd) ([]byte, error) {
	var out, errs capped
	cmd.Stdout, cmd.Stderr = &out, &errs
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git: %w: %s", err, tail(string(errs.text)))
	}
	return out.text, nil
}

func tail(text string) string {
	text = strings.TrimSpace(text)
	if len(text) > 600 {
		text = "…" + text[len(text)-600:]
	}
	return text
}

func (r Remote) command(ctx context.Context, dir string, args ...string) (*exec.Cmd, error) {
	at, err := url.Parse(r.URL)
	if err != nil || at.User != nil || at.Scheme != "https" && at.Scheme != "http" {
		return nil, errors.New("a project is cloned from an http(s) address without a login in it")
	}
	user, password, err := r.Login(ctx)
	if err != nil {
		return nil, err
	}
	cmd := command(ctx, dir, append([]string{"-c", "protocol." + at.Scheme + ".allow=always", "-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"}, args...)...)
	login := base64.StdEncoding.EncodeToString([]byte(user + ":" + password))
	cmd.Env = append(cmd.Env, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=http."+at.Scheme+"://"+at.Host+"/.extraHeader", "GIT_CONFIG_VALUE_0=Authorization: Basic "+login)
	return cmd, nil
}

var refused = regexp.MustCompile(`Authentication failed|could not read Username|returned error: 40[13]`)

func fetch(ctx context.Context, dir string, r Remote, args ...string) error {
	longest := cmp.Or(r.Longest, longestClone)
	limited, cancel := context.WithTimeout(ctx, longest)
	defer cancel()
	cmd, err := r.command(limited, dir, append([]string{"fetch", "-q", "--no-tags", "--no-write-fetch-head", r.URL}, args...)...)
	if err != nil {
		return err
	}
	watched := make(chan struct{})
	defer close(watched)
	go func() {
		for {
			select {
			case <-watched:
				return
			case <-time.After(time.Second):
				if size(dir) > largestClone {
					cancel()
				}
			}
		}
	}()
	if _, err = output(cmd); err == nil {
		return nil
	}
	switch {
	case size(dir) > largestClone:
		err = fmt.Errorf("the project is larger than %d GiB, the most a clone may have", largestClone>>30)
	case limited.Err() != nil && ctx.Err() == nil:
		err = fmt.Errorf("the project did not arrive within %s, the longest a clone may take", longest)
	case r.Lacks != nil && refused.MatchString(err.Error()):
		if reason := r.Lacks(ctx); reason != "" {
			err = errors.New(reason)
		}
	}
	unfinished, _ := filepath.Glob(filepath.Join(dir, "objects", "pack", "tmp_*"))
	for _, name := range unfinished {
		os.Remove(name)
	}
	return err
}

func size(dir string) (total int64) {
	filepath.WalkDir(dir, func(_ string, e fs.DirEntry, err error) error {
		if err == nil && !e.IsDir() {
			if info, err := e.Info(); err == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}
