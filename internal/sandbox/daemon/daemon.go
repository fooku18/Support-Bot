//go:build linux

package daemon

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"lumi/internal/sandbox"
)

const (
	worker      = 1000
	mostRequest = 8 << 20
	reserveSize = 32 << 20
)

type Daemon struct {
	root      string
	cache     string
	self      string
	worker    int
	keyHash   []byte
	env       []string
	log       *slog.Logger
	calls     calls
	commands  commands
	mu        sync.Mutex
	importing sync.Mutex
	provided  map[string][]string
	checkouts map[string]*checkout
	engine    engine
}

func Serve(ctx context.Context) error {
	keyHash, err := hex.DecodeString(os.Getenv(sandbox.KeyHash))
	if err != nil || len(keyHash) != sha256.Size {
		return fmt.Errorf("%s must hold the SHA-256 of the key the server uses, as 64 hex digits", sandbox.KeyHash)
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	d := &Daemon{
		root: or(os.Getenv("SANDBOX_ROOT"), sandbox.Root), cache: or(os.Getenv("SANDBOX_CACHE"), sandbox.Cache),
		self: self, worker: worker, keyHash: keyHash, checkouts: map[string]*checkout{},
		log: slog.New(slog.NewJSONHandler(os.Stderr, nil)),
	}
	if os.Getuid() != 0 {
		return errors.New("the sandbox daemon must be started as root; it runs commands as user 1000")
	}
	if err := d.prepare(); err != nil {
		return err
	}
	stopEngine, err := d.serveDocker(ctx)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", or(os.Getenv("SANDBOX_LISTEN"), fmt.Sprintf(":%d", sandbox.Port)))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: d.handler(), ReadHeaderTimeout: 10 * time.Second}
	d.log.Info("listening", "address", listener.Addr().String())
	go func() {
		<-ctx.Done()
		d.commands.stopAll()
		stopEngine()
		server.Close()
	}()
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func or(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func (d *Daemon) hidden(parts ...string) string {
	return filepath.Join(append([]string{d.root, ".lumi"}, parts...)...)
}

func (d *Daemon) prepare() error {
	if err := errors.Join(os.Chown(d.root, 0, 0), os.Chmod(d.root, 0o755)); err != nil {
		return fmt.Errorf("make %s the daemon's own: %w", d.root, err)
	}
	if _, err := os.Stat(d.cache); err != nil {
		d.cache = filepath.Join(d.root, ".cache")
	}
	for dir, mode := range map[string]os.FileMode{d.hidden(): 0o755, d.hidden("stores"): 0o755, d.hidden("bin"): 0o755, filepath.Join(d.root, ".media"): 0o755} {
		if err := os.MkdirAll(dir, mode); err != nil {
			return err
		}
	}
	for _, dir := range []string{d.cache, d.home(), filepath.Join(d.root, ".tmp"), filepath.Join(d.root, ".git-deps")} {
		if err := errors.Join(os.MkdirAll(dir, 0o755), os.Chown(dir, d.worker, d.worker)); err != nil {
			return err
		}
	}
	d.reserve()
	if err := errors.Join(os.WriteFile(d.hidden("excluded"), []byte("/"+aside+"/\n"), 0o644), d.installDocker()); err != nil {
		return err
	}
	d.env = d.environment()
	return d.configureGit()
}

func (d *Daemon) home() string { return filepath.Join(d.root, ".home") }

func (d *Daemon) reserve() {
	f, err := os.OpenFile(d.hidden("reserve"), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	if err := syscall.Fallocate(int(f.Fd()), 0, 0, reserveSize); err != nil {
		os.Remove(f.Name())
	}
}

func (d *Daemon) withReserve(do func() error) error {
	err := do()
	if !full(err) {
		return err
	}
	os.Remove(d.hidden("reserve"))
	defer d.reserve()
	return do()
}

func full(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) || err != nil && strings.Contains(err.Error(), "No space left on device")
}

func (d *Daemon) environment() []string {
	env := map[string]string{}
	for _, pair := range os.Environ() {
		if name, value, _ := strings.Cut(pair, "="); !strings.HasPrefix(name, "SANDBOX_") {
			env[name] = value
		}
	}
	for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"} {
		value := or(env[name], env[strings.ToLower(name)])
		if value != "" {
			env[name], env[strings.ToLower(name)] = value, value
		}
	}
	for name, value := range map[string]string{
		"PATH": d.hidden("bin") + ":" + or(env["PATH"], "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
		"HOME": d.home(), "USER": "sandbox", "LOGNAME": "sandbox", "SHELL": "/bin/bash", "LANG": "C.UTF-8",
		"TMPDIR":            filepath.Join(d.root, ".tmp"),
		"GIT_CONFIG_GLOBAL": filepath.Join(d.root, ".git-deps", "gitconfig"), "GIT_TERMINAL_PROMPT": "0",
		"GIT_SSH_COMMAND":    "ssh -o BatchMode=yes -o ConnectTimeout=5",
		"DOCKER_CONFIG":      filepath.Join(d.home(), ".docker"),
		"NODE_USE_ENV_PROXY": "1", "NX_TUI": "false", "NX_NATIVE_COMMAND_RUNNER": "false",
		"XDG_CACHE_HOME": d.cache, "npm_config_cache": d.cache + "/npm", "npm_config_store_dir": d.cache + "/pnpm", "YARN_CACHE_FOLDER": d.cache + "/yarn",
		"GOMODCACHE": d.cache + "/go/mod", "GOCACHE": d.cache + "/go/build", "PIP_CACHE_DIR": d.cache + "/pip",
		"COMPOSER_CACHE_DIR": d.cache + "/composer", "CARGO_HOME": d.cache + "/cargo", "GRADLE_USER_HOME": d.cache + "/gradle",
	} {
		env[name] = value
	}
	if d.engine.socket != "" {
		env["DOCKER_HOST"] = "unix://" + d.engine.socket
	}
	var out []string
	for name, value := range env {
		out = append(out, name+"="+value)
	}
	slices.Sort(out)
	return out
}

func (d *Daemon) handler() http.Handler {
	mux := http.NewServeMux()
	plain(mux, "health", d.health)
	plain(mux, "past", d.past)
	plain(mux, "start", d.start)
	plain(mux, "follow", d.follow)
	plain(mux, "stop", d.stop)
	plain(mux, "stop-run", d.stopRun)
	plain(mux, "listening", d.listening)
	plain(mux, "stat", d.stat)
	plain(mux, "read", d.read)
	once(mux, d, "write", func(in sandbox.Write) string { return in.Call }, d.write)
	once(mux, d, "mkdir", func(in sandbox.MakeDir) string { return in.Call }, d.mkdir)
	once(mux, d, "delete", func(in sandbox.Delete) string { return in.Call }, d.delete)
	plain(mux, "list", d.list)
	plain(mux, "search", d.search)
	once(mux, d, "rules", func(in sandbox.RulesFor) string { return in.Call }, d.rules)
	plain(mux, "tree", d.tree)
	plain(mux, "references", d.references)
	once(mux, d, "screenshot", func(in sandbox.Page) string { return in.Call }, d.screenshot)
	once(mux, d, "video", func(in sandbox.Page) string { return in.Call }, d.video)
	plain(mux, "attach", d.attach)
	mux.HandleFunc("PUT /v1/import", d.upload(d.importProject))
	mux.HandleFunc("PUT /v1/restore", d.upload(d.restore))
	mux.HandleFunc("PUT /v1/dependency", d.upload(d.dependency))
	mux.HandleFunc("GET /v1/pack", d.pack)
	mux.HandleFunc("GET "+sandbox.MediaPath+"{name}", d.media)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !d.knows(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (d *Daemon) knows(r *http.Request) bool {
	key, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	sum := sha256.Sum256([]byte(key))
	return bearer && subtle.ConstantTimeCompare(sum[:], d.keyHash) == 1
}

func plain[In, Out any](mux *http.ServeMux, name string, do func(ctx context.Context, in In) (Out, error)) {
	mux.HandleFunc("POST /v1/"+name, func(w http.ResponseWriter, r *http.Request) {
		var in In
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, mostRequest)).Decode(&in); err != nil {
			reply(w, nil, &sandbox.Failure{Code: sandbox.Invalid, Message: "the request does not fit: " + err.Error()})
			return
		}
		out, err := do(r.Context(), in)
		reply(w, out, err)
	})
}

func once[In, Out any](mux *http.ServeMux, d *Daemon, name string, call func(In) string, do func(ctx context.Context, in In) (Out, error)) {
	plain(mux, name, func(ctx context.Context, in In) (json.RawMessage, error) {
		return d.calls.once(call(in), func() (any, error) { return do(context.WithoutCancel(ctx), in) })
	})
}

func reply(w http.ResponseWriter, out any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err == nil {
		json.NewEncoder(w).Encode(out)
		return
	}
	f, known := errors.AsType[*sandbox.Failure](err)
	switch {
	case known:
	case full(err):
		f = &sandbox.Failure{Code: sandbox.NoSpace, Message: noSpace}
	default:
		f = &sandbox.Failure{Code: sandbox.Broken, Message: err.Error()}
	}
	w.WriteHeader(http.StatusUnprocessableEntity)
	json.NewEncoder(w).Encode(f)
}

const noSpace = "the disk of the sandbox is full. Free space with `docker system prune -af` or by deleting build output, and look with `df -h /workspace`"

func (d *Daemon) upload(do func(ctx context.Context, in []byte, body *http.Request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out, err := do(r.Context(), []byte(r.URL.Query().Get("in")), r)
		reply(w, out, err)
	}
}

func (d *Daemon) health(context.Context, struct{}) (sandbox.Health, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	h := sandbox.Health{Protocol: sandbox.Protocol, Checkouts: []string{}}
	for name := range d.checkouts {
		h.Checkouts = append(h.Checkouts, name)
	}
	slices.Sort(h.Checkouts)
	return h, nil
}

func (d *Daemon) past(_ context.Context, in sandbox.Past) (json.RawMessage, error) {
	return d.calls.past(in.Call)
}

func (d *Daemon) media(w http.ResponseWriter, r *http.Request) {
	name, err := url.PathUnescape(r.PathValue("name"))
	if err != nil || !mediaName.MatchString(name) {
		reply(w, nil, fail(sandbox.NotFound, "there is no recording named %q", name))
		return
	}
	http.ServeFile(w, r, filepath.Join(d.root, ".media", name))
}

func fail(code, format string, args ...any) error {
	return &sandbox.Failure{Code: code, Message: fmt.Sprintf(format, args...)}
}

const mostCalls = 5000

type calls struct {
	mu    sync.Mutex
	known map[string]*answered
	order []string
}

type answered struct {
	done chan struct{}
	raw  json.RawMessage
	err  error
}

func (c *calls) once(id string, do func() (any, error)) (json.RawMessage, error) {
	c.mu.Lock()
	a, again := c.known[id]
	if !again || id == "" {
		a = &answered{done: make(chan struct{})}
		if c.known == nil {
			c.known = map[string]*answered{}
		}
		c.known[id] = a
		if c.order = append(c.order, id); len(c.order) > mostCalls {
			delete(c.known, c.order[0])
			c.order = c.order[1:]
		}
	}
	c.mu.Unlock()
	if again && id != "" {
		<-a.done
		return a.raw, a.err
	}
	defer close(a.done)
	out, err := do()
	if err == nil {
		a.raw, err = json.Marshal(out)
	}
	a.err = err
	return a.raw, a.err
}

func (c *calls) past(id string) (json.RawMessage, error) {
	c.mu.Lock()
	a := c.known[id]
	c.mu.Unlock()
	if a == nil {
		return nil, fail(sandbox.NotFound, "this call was not made")
	}
	<-a.done
	return a.raw, a.err
}
