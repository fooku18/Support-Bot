//go:build linux

package daemon_test

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"lumi/e2e/boxes"
	"lumi/e2e/patience"
	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
	"lumi/internal/spec"
)

type bench struct {
	t      *testing.T
	c      *sandbox.Client
	boxes  *boxes.Processes
	root   string
	base   string
	serial int
}

func newBench(t *testing.T, files map[string]string) *bench {
	t.Helper()
	b := &bench{t: t, boxes: boxes.New(t)}
	b.open(files)
	return b
}

func (b *bench) open(files map[string]string) {
	b.t.Helper()
	b.must(b.boxes.Create(b.t.Context(), box.Spec{Name: "one", Key: "the key"}))
	p := b.boxes.Get("one")
	b.root = p.Root
	b.c = &sandbox.Client{Base: "http://" + p.Address, Key: "the key", HTTP: http.DefaultClient}
	bundle := b.project(files)
	in := sandbox.Import{Name: "app", URL: "https://gitlab.example.com/group/app.git", Branch: "main", Base: b.base}
	_, err := sandbox.Upload[struct{}](b.t.Context(), b.c, "import", in, func() (io.ReadCloser, error) { return os.Open(bundle) })
	b.must(err)
}

func (b *bench) must(err error) {
	b.t.Helper()
	if err != nil {
		b.t.Fatal(err)
	}
}

func shell(t *testing.T, dir, text string) string {
	t.Helper()
	cmd := exec.Command("bash", "-ec", text)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=a", "GIT_AUTHOR_EMAIL=a@example.com", "GIT_COMMITTER_NAME=a", "GIT_COMMITTER_EMAIL=a@example.com")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", text, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (b *bench) project(files map[string]string) string {
	b.t.Helper()
	dir := b.t.TempDir()
	for name, content := range files {
		b.must(os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755))
		b.must(os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644))
	}
	b.base = shell(b.t, dir, "git init -q -b main . && git add -A && git commit -q --allow-empty -m first && git update-ref refs/lumi/base HEAD && git bundle create -q /"+strings.TrimPrefix(dir, "/")+".bundle refs/lumi/base && git rev-parse HEAD")
	return dir + ".bundle"
}

func (b *bench) call() string {
	b.serial++
	return fmt.Sprint("run:", b.serial)
}

func (b *bench) begin(in sandbox.Start) sandbox.Command {
	b.t.Helper()
	if in.ID == "" {
		in.ID = b.call()
	}
	if in.Dir == "" {
		in.Dir = "app"
	}
	c, err := sandbox.Call[sandbox.Command](b.t.Context(), b.c, "start", in)
	b.must(err)
	return c
}

func (b *bench) wait(id string) sandbox.Command {
	b.t.Helper()
	for {
		c, err := sandbox.Call[sandbox.Command](b.t.Context(), b.c, "follow", sandbox.Follow{ID: id, Last: 20_000, Wait: 20})
		b.must(err)
		if !c.Running {
			return c
		}
	}
}

func (b *bench) run(text string) sandbox.Command {
	b.t.Helper()
	id := b.call()
	b.begin(sandbox.Start{ID: id, Text: text, Seconds: 60})
	return b.wait(id)
}

func (b *bench) alive(marker string) int {
	b.t.Helper()
	n := 0
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		line, _ := os.ReadFile("/proc/" + e.Name() + "/cmdline")
		if bytes.HasPrefix(line, []byte("sleep\x00"+marker)) {
			n++
		}
	}
	return n
}

func TestACommandRunsInACheckout(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-5")
	b := newBench(t, map[string]string{"src/a.txt": "one\n"})
	c := b.run("id -u; cat src/a.txt; echo wrong >&2; exit 3")
	if string(c.Output) != "1000\none\nwrong\n" || c.Exit != 3 || c.Running || c.TimedOut {
		t.Errorf("got %+v: %s", c, c.Output)
	}
	if c := b.run("git status --short; git log --oneline | wc -l; git rev-parse --abbrev-ref HEAD origin/HEAD; git remote get-url origin"); string(c.Output) != "1\nmain\norigin/main\nhttps://gitlab.example.com/group/app.git\n" {
		t.Errorf("git sees %q", c.Output)
	}
	if _, err := sandbox.Call[sandbox.Command](t.Context(), b.c, "start", sandbox.Start{ID: "x", Dir: "app/none", Text: "true"}); !sandbox.Is(err, sandbox.NotFound) {
		t.Errorf("a missing directory gives %v", err)
	}
}

func TestNothingOfACommandSurvivesIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-6")
	b := newBench(t, nil)
	hide := func(marker string) string {
		return "trap '' TERM; (setsid sleep " + marker + " & disown) ; setsid bash -c \"trap '' TERM; (sleep " + marker + "; true) & wait\" & sleep 0.3; echo started;"
	}
	if c := b.run(hide("7101")); string(c.Output) != "started\n" || b.alive("7101") != 0 {
		t.Fatalf("after the end of %q %d processes live", c.Output, b.alive("7101"))
	}
	id := b.call()
	b.begin(sandbox.Start{ID: id, Text: hide("7102") + " wait; sleep 7102", Seconds: 1})
	if c := b.wait(id); !c.TimedOut || b.alive("7102") != 0 {
		t.Errorf("after the limit %d processes live: %+v", b.alive("7102"), c)
	}
	id = b.call()
	b.begin(sandbox.Start{ID: id, Text: hide("7103") + " sleep 7103"})
	for until := time.Now().Add(patience.For(10 * time.Second)); b.alive("7103") < 2; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(until) {
			t.Fatal("the command did not start")
		}
	}
	c, err := sandbox.Call[sandbox.Command](t.Context(), b.c, "stop", sandbox.Stop{ID: id})
	b.must(err)
	if !c.Stopped || c.Running || b.alive("7103") != 0 {
		t.Errorf("after stopping it %d processes live: %+v", b.alive("7103"), c)
	}
}

func TestOnlyTheServerUsesTheDaemon(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-14")
	b := newBench(t, nil)
	for _, key := range []string{"", "another key"} {
		stranger := *b.c
		stranger.Key = key
		if _, err := sandbox.Call[sandbox.Health](t.Context(), &stranger, "health", nil); !sandbox.Is(err, sandbox.Refused) {
			t.Errorf("with the key %q the daemon says %v", key, err)
		}
	}
	c := b.run("env; cat /proc/$PPID/environ | tr '\\0' '\\n'; curl -s -o /dev/null -w '%{http_code}' -X POST " + b.c.Base + "/v1/health")
	if text := string(c.Output); strings.Contains(text, "the key") || strings.Contains(text, "SANDBOX_") || !strings.HasSuffix(text, "401") {
		t.Errorf("a command sees %s", text)
	}
}

func TestEndlessOutputIsBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-27")
	b := newBench(t, nil)
	id := b.call()
	b.begin(sandbox.Start{ID: id, Text: "yes 0123456789 | head -c 100000000; echo; echo the end", Seconds: 600})
	c := b.wait(id)
	if !strings.HasSuffix(string(c.Output), "\nthe end\n") || len(c.Output) > 20_000 || c.Before < 99_000_000 {
		t.Errorf("got %d bytes from %d: %+v", len(c.Output), c.Before, c.Exit)
	}
	used, err := strconv.Atoi(shell(t, "/", fmt.Sprintf("awk '/VmHWM/ {print $2}' /proc/%d/status", b.boxes.Get("one").Pid())))
	if err != nil || used > 200_000 {
		t.Errorf("the daemon used %d kB, %v", used, err)
	}
}

func TestAProcessStaysInTheBackground(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-8")
	b := newBench(t, nil)
	c := b.begin(sandbox.Start{Background: true, Text: "echo first; read -t 0.5 < <(:); exec python3 -m http.server 7201 --bind 127.0.0.1 2>&1"})
	if c.Name != "p1" || !c.Running {
		t.Fatalf("got %+v", c)
	}
	open, err := sandbox.Call[bool](t.Context(), b.c, "listening", sandbox.Listening{Port: 7201, Wait: 20})
	b.must(err)
	logs := func(call string) string {
		c, err := sandbox.Call[sandbox.Command](t.Context(), b.c, "follow", sandbox.Follow{ID: "p1", Unread: call})
		b.must(err)
		return string(c.Output)
	}
	first, again, second := logs("a"), logs("a"), logs("b")
	if !open || !strings.HasPrefix(first, "first\n") || again != first || second != "" {
		t.Errorf("open=%v, first %q, again %q, then %q", open, first, again, second)
	}
	_, err = sandbox.Call[struct{}](t.Context(), b.c, "stop-run", sandbox.StopRun{Run: "run"})
	b.must(err)
	if c, _ := sandbox.Call[sandbox.Command](t.Context(), b.c, "follow", sandbox.Follow{ID: "p1"}); !c.Running {
		t.Error("the end of the run stopped a process in the background")
	}
	if c, err := sandbox.Call[sandbox.Command](t.Context(), b.c, "stop", sandbox.Stop{ID: "p1"}); err != nil || c.Running || !c.Stopped {
		t.Errorf("stopping gives %+v, %v", c, err)
	}
	if open, _ := sandbox.Call[bool](t.Context(), b.c, "listening", sandbox.Listening{Port: 7201}); open {
		t.Error("the port is still open")
	}
}

func (b *bench) read(p string) (sandbox.File, error) {
	return sandbox.Call[sandbox.File](b.t.Context(), b.c, "read", sandbox.Path{Path: p})
}

func (b *bench) write(p, content string) error {
	_, err := sandbox.Call[sandbox.Answer](b.t.Context(), b.c, "write", sandbox.Write{Call: b.call(), Path: p, Content: []byte(content)})
	return err
}

func TestFileToolsStayInTheCheckout(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-4")
	b := newBench(t, map[string]string{"docs/a.md": "text\n"})
	b.must(os.WriteFile(filepath.Join(b.root, "outside"), []byte("outside"), 0o666))
	if c := b.run("ln -s docs/a.md inside.md; ln -s " + b.root + "/outside out; ln -s .. up; ln -s / all; ln -s " + b.root + "/none new; mkfifo pipe; mkdir -p .git; touch .git/config; ln -s .git g; ln -s ../.git/config docs/c"); c.Exit != 0 {
		t.Fatalf("%s", c.Output)
	}
	if f, err := b.read("app/inside.md"); err != nil || string(f.Content) != "text\n" {
		t.Errorf("a link inside the checkout gives %q, %v", f.Content, err)
	}
	for _, p := range []string{"app/out", "app/up/outside", "app/all/etc/passwd", "app/../outside", "../../etc/passwd", "app/.git/config", "app/docs/../.GIT/config", "app/g/config", "app/g/new", "app/docs/c", ".lumi/reserve", ".home"} {
		if f, err := b.read(p); err == nil {
			t.Errorf("%s can be read: %q", p, f.Content)
		}
		if err := b.write(p, "changed"); err == nil {
			t.Errorf("%s can be written", p)
		}
		if _, err := sandbox.Call[struct{}](t.Context(), b.c, "delete", sandbox.Delete{Call: b.call(), Path: p, Recursive: true}); err == nil && p != "app/out" {
			t.Errorf("%s can be deleted", p)
		}
	}
	for _, p := range []string{"app/new", "app/inside.md", "app", "app/docs"} {
		if err := b.write(p, "changed"); err == nil {
			t.Errorf("a write replaced %s", p)
		}
	}
	if raw, err := os.ReadFile(filepath.Join(b.root, "outside")); err != nil || string(raw) != "outside" {
		t.Errorf("the file outside holds %q, %v", raw, err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := b.read("app/pipe")
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Error("a pipe was read")
		}
	case <-time.After(patience.For(10 * time.Second)):
		t.Error("reading a pipe hangs")
	}
}

func TestFilesAreWrittenAsTheUserOfTheCommands(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-3")
	b := newBench(t, map[string]string{"run.sh": "#!/bin/sh\necho one\n", ".gitignore": "build/\n"})
	b.run("chmod +x run.sh; mkdir build; echo x > build/out.txt")
	f, err := b.read("app/run.sh")
	b.must(err)
	put := sandbox.Write{Call: "run:edit", Path: "app/run.sh", Content: []byte("#!/bin/sh\necho two\n"), Sum: f.Sum, Answer: "done"}
	for range 2 {
		if a, err := sandbox.Call[sandbox.Answer](t.Context(), b.c, "write", put); err != nil || a.Answer != "done" {
			t.Fatalf("the write gives %+v, %v", a, err)
		}
	}
	if past, err := sandbox.Call[sandbox.Answer](t.Context(), b.c, "past", sandbox.Past{Call: "run:edit"}); err != nil || past.Answer != "done" {
		t.Errorf("the write is remembered as %+v, %v", past, err)
	}
	put.Call = "run:stale"
	if _, err := sandbox.Call[sandbox.Answer](t.Context(), b.c, "write", put); !sandbox.Is(err, sandbox.Stale) {
		t.Errorf("a write over a changed file gives %v", err)
	}
	b.must(b.write("/workspace/app/new/deep/file.txt", "text"))
	if c := b.run("./run.sh; echo more >> new/deep/file.txt; touch new/deep/other new/x; stat -c '%a %u' run.sh new new/deep/file.txt"); string(c.Output) != "two\n755 1000\n755 1000\n644 1000\n" {
		t.Errorf("a command sees %s", c.Output)
	}
	list := func(in sandbox.List) string {
		out, err := sandbox.Call[sandbox.Listed](t.Context(), b.c, "list", in)
		b.must(err)
		var names []string
		for _, e := range out.Entries {
			names = append(names, e.Path)
		}
		return strings.Join(names, " ")
	}
	for want, in := range map[string]sandbox.List{
		"app app/new app/run.sh":                                   {Path: ".", Depth: 2},
		"new new/deep new/deep/file.txt":                           {Path: "app", Depth: 3, Patterns: []string{"**/*.{txt,md}"}},
		".gitignore build build/out.txt new new/deep new/x run.sh": {Path: "app", Depth: 2, Hidden: true, Ignored: true},
		"new new/deep": {Path: "app", Depth: 5, Dirs: true},
	} {
		if got := list(in); got != want {
			t.Errorf("%+v lists %q, want %q", in, got, want)
		}
	}
}

func TestSearchingReadsWhatGitDoesNotIgnore(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-3")
	b := newBench(t, map[string]string{"src/a.go": "package a\n\nfunc Total() int {\n\treturn 1\n}\n", "src/b.ts": "const total = 1\n", ".gitignore": "dist\n", ".env.example": "TOTAL=1\n"})
	b.run("mkdir dist; echo total > dist/x.ts; echo 'let total = 2' > src/new.ts")
	find := func(in sandbox.Search) (out []string) {
		found, err := sandbox.Call[sandbox.Matches](t.Context(), b.c, "search", in)
		b.must(err)
		for _, f := range found.Files {
			for _, l := range f.Lines {
				out = append(out, fmt.Sprintf("%s:%d:%d:%s", f.Path, l.Number, l.Column, l.Text))
			}
		}
		return out
	}
	for name, c := range map[string]struct {
		in   sandbox.Search
		want []string
	}{
		"case":    {sandbox.Search{Pattern: "total", Path: "."}, []string{"app/src/b.ts:1:7:const total = 1", "app/src/new.ts:1:5:let total = 2"}},
		"glob":    {sandbox.Search{Pattern: `(?i)total\b`, Path: "app/**/*.go"}, []string{"app/src/a.go:3:6:func Total() int {"}},
		"context": {sandbox.Search{Pattern: `^func \w+`, Path: "app/src/a.go", Context: 1}, []string{"app/src/a.go:2:0:", "app/src/a.go:3:1:func Total() int {", "app/src/a.go:4:0:\treturn 1"}},
		"hidden":  {sandbox.Search{Pattern: "total", Path: "app", IgnoreCase: true, Hidden: true, PerFile: 1}, []string{"app/.env.example:1:1:TOTAL=1", "app/src/a.go:3:6:func Total() int {", "app/src/b.ts:1:7:const total = 1", "app/src/new.ts:1:5:let total = 2"}},
	} {
		if got := find(c.in); !slices.Equal(got, c.want) {
			t.Errorf("%s: got %q", name, got)
		}
	}
	if _, err := sandbox.Call[sandbox.Matches](t.Context(), b.c, "search", sandbox.Search{Pattern: "(", Path: "app"}); !sandbox.Is(err, sandbox.Invalid) {
		t.Errorf("a broken pattern gives %v", err)
	}
}

func TestADaemonThatDiesIsLost(t *testing.T) {
	t.Parallel()
	b := newBench(t, nil)
	b.boxes.Get("one").Kill()
	b.c.Patience = time.Second
	_, err := sandbox.Call[sandbox.Health](t.Context(), b.c, "health", nil)
	if _, lost := errors.AsType[*sandbox.Lost](err); !lost {
		t.Errorf("got %v", err)
	}
}
