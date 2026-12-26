//go:build linux

package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"

	"lumi/internal/sandbox"
)

const (
	baseRef        = "refs/lumi/base"
	workRef        = "refs/lumi/work"
	largestFile    = 16 << 20
	mostChanged    = 10_000
	mostLeftOut    = 20
	mostReferences = 1000
)

var (
	checkoutName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)
	objectName   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	hostName     = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{0,252}$`)
	projectPath  = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$`)
)

var safely = []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always"}

func run(cmd *exec.Cmd) ([]byte, error) {
	var out, errs bytes.Buffer
	if cmd.Stdout == nil {
		cmd.Stdout = &out
	}
	cmd.Stderr = &errs
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%s: %w: %s", strings.Join(cmd.Args[:min(len(cmd.Args), 3)], " "), err, strings.TrimSpace(errs.String()))
	}
	return out.Bytes(), nil
}

func bareEnvironment() []string {
	return []string{
		"PATH=" + os.Getenv("PATH"), "HOME=/nonexistent", "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0",
		"GIT_AUTHOR_NAME=Lumi", "GIT_AUTHOR_EMAIL=lumi@example.invalid", "GIT_AUTHOR_DATE=@946684800 +0000",
		"GIT_COMMITTER_NAME=Lumi", "GIT_COMMITTER_EMAIL=lumi@example.invalid", "GIT_COMMITTER_DATE=@946684800 +0000",
	}
}

func (c *checkout) command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append(slices.Clone(safely), args...)...)
	cmd.Dir = c.dir
	cmd.Env = append(bareEnvironment(), "GIT_DIR="+c.store, "GIT_WORK_TREE="+c.dir, "GIT_INDEX_FILE="+filepath.Join(c.store, "index"))
	return cmd
}

func (d *Daemon) git(ctx context.Context, c *checkout, stdin []byte, args ...string) ([]byte, error) {
	cmd := c.command(ctx, append([]string{"--literal-pathspecs"}, args...)...)
	cmd.Stdin = bytes.NewReader(stdin)
	return run(cmd)
}

func (d *Daemon) asWorker(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append(slices.Clone(safely), args...)...)
	cmd.Dir, cmd.Env = dir, append(bareEnvironment(), "TMPDIR="+filepath.Join(d.root, ".tmp"))
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(d.worker), Gid: uint32(d.worker)}}
	return run(cmd)
}

func (d *Daemon) receive(r *http.Request) (string, error) {
	f, err := os.CreateTemp(d.hidden(), "incoming-")
	if err != nil {
		return "", err
	}
	_, err = io.Copy(f, r.Body)
	if err = errors.Join(err, f.Close(), os.Chmod(f.Name(), 0o644)); err != nil {
		os.Remove(f.Name())
	}
	return f.Name(), err
}

func (d *Daemon) importProject(ctx context.Context, raw []byte, r *http.Request) (any, error) {
	var in sandbox.Import
	if err := json.Unmarshal(raw, &in); err != nil || !checkoutName.MatchString(in.Name) || !objectName.MatchString(in.Base) {
		return nil, fail(sandbox.Invalid, "the checkout needs a plain name and the commit it is based on")
	}
	ctx = context.WithoutCancel(ctx)
	d.importing.Lock()
	defer d.importing.Unlock()
	d.mu.Lock()
	known := d.checkouts[in.Name]
	d.mu.Unlock()
	if known != nil {
		if known.base != in.Base {
			return nil, fail(sandbox.Exists, "%s exists already at another commit", in.Name)
		}
		return struct{}{}, nil
	}
	c := &checkout{name: in.Name, dir: filepath.Join(d.root, in.Name), store: d.hidden("stores", in.Name), base: in.Base, shown: map[shown]bool{}}
	if err := errors.Join(os.RemoveAll(c.dir), os.RemoveAll(c.store)); err != nil {
		return nil, err
	}
	bundle, err := d.receive(r)
	if err != nil {
		return nil, err
	}
	defer os.Remove(bundle)
	if err := d.unpack(ctx, c, in, bundle); err != nil {
		os.RemoveAll(c.dir)
		os.RemoveAll(c.store)
		return nil, err
	}
	d.mu.Lock()
	d.checkouts[in.Name] = c
	d.mu.Unlock()
	return struct{}{}, nil
}

func (d *Daemon) unpack(ctx context.Context, c *checkout, in sandbox.Import, bundle string) error {
	if err := errors.Join(os.MkdirAll(c.store, 0o755), os.Mkdir(c.dir, 0o755), os.Chown(c.dir, d.worker, d.worker)); err != nil {
		return err
	}
	for _, args := range [][]string{{"init", "-q", "--template="}, {"config", "core.excludesFile", d.hidden("excluded")}} {
		if _, err := d.git(ctx, c, nil, args...); err != nil {
			return err
		}
	}
	grafts := []byte(strings.Join(in.Shallow, "\n") + "\n")
	if len(in.Shallow) > 0 {
		if err := os.WriteFile(filepath.Join(c.store, "shallow"), grafts, 0o644); err != nil {
			return err
		}
	}
	if _, err := d.git(ctx, c, nil, "fetch", "-q", "--no-tags", bundle, baseRef+":"+baseRef); err != nil {
		return err
	}
	tree, err := d.git(ctx, c, nil, "rev-parse", "--verify", in.Base+"^{tree}")
	if err != nil {
		return err
	}
	c.tree = strings.TrimSpace(string(tree))
	if _, err := d.asWorker(ctx, c.dir, "init", "-q", "--template=", "-b", in.Branch); err != nil {
		return err
	}
	if err := d.lend(c); err != nil {
		return err
	}
	if len(in.Shallow) > 0 {
		shallow := filepath.Join(c.dir, ".git", "shallow")
		if err := errors.Join(os.WriteFile(shallow, grafts, 0o644), os.Chown(shallow, d.worker, d.worker)); err != nil {
			return err
		}
	}
	for _, args := range [][]string{
		{"config", "remote.origin.url", in.URL},
		{"config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"},
		{"update-ref", "refs/remotes/origin/" + in.Branch, in.Base},
		{"symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + in.Branch},
		{"checkout", "-q", "-B", in.Branch, "--track", "refs/remotes/origin/" + in.Branch},
	} {
		if _, err := d.asWorker(ctx, c.dir, args...); err != nil {
			return err
		}
	}
	if err := c.takeIndex(); err != nil {
		return err
	}
	if c.files, err = os.OpenRoot(c.dir); err != nil {
		return err
	}
	names, err := d.git(ctx, c, nil, "ls-tree", "-r", "--name-only", "-z", in.Base)
	for name := range strings.SplitSeq(string(names), "\x00") {
		if ruleFile.MatchString(name) {
			c.rules = append(c.rules, name)
		}
	}
	return err
}

func (d *Daemon) lend(c *checkout) error {
	from, to := filepath.Join(c.store, "objects"), filepath.Join(c.dir, ".git", "objects")
	return filepath.WalkDir(from, func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		target := filepath.Join(to, rel)
		if e.IsDir() {
			if err := os.Mkdir(target, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
			return os.Lchown(target, d.worker, d.worker)
		}
		if err := os.Link(p, target); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
		return nil
	})
}

func (c *checkout) takeIndex() error {
	raw, err := os.ReadFile(filepath.Join(c.dir, ".git", "index"))
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(c.store, "index"), raw, 0o600)
}

func split(raw []byte) []string {
	if len(raw) == 0 {
		return nil
	}
	return strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00")
}

func (d *Daemon) record(ctx context.Context, c *checkout) (tree string, leftOut []string, err error) {
	os.Remove(filepath.Join(c.store, "index.lock"))
	raw, err := d.git(ctx, c, nil, "ls-files", "-z", "-m", "-d", "-o", "--exclude-standard")
	if err != nil {
		return "", nil, err
	}
	candidates := split(raw)
	slices.Sort(candidates)
	candidates = slices.Compact(candidates)
	var take, large []string
	for _, p := range candidates {
		if strings.HasSuffix(p, "/") {
			leftOut = append(leftOut, strings.TrimSuffix(p, "/")+" (a repository of its own)")
			continue
		}
		if c.replaced(filepath.Dir(p)) {
			continue
		}
		if info, err := c.files.Lstat(p); err == nil && info.Size() > largestFile {
			leftOut = append(leftOut, fmt.Sprintf("%s (%d MiB)", p, info.Size()>>20))
			large = append(large, p)
			continue
		}
		take = append(take, p)
	}
	if len(take) > mostChanged {
		return "", nil, fail(sandbox.TooLarge, "%d files are new or changed, more than %d; put build output into .gitignore or delete it, for example %s", len(take), mostChanged, take[0])
	}
	if len(take) > 0 {
		if _, err := d.git(ctx, c, []byte(strings.Join(take, "\x00")+"\x00"), "update-index", "-z", "--add", "--remove", "--replace", "--stdin"); err != nil {
			return "", nil, err
		}
	}
	if len(large) > 0 {
		if _, err := d.git(ctx, c, []byte(strings.Join(large, "\x00")+"\x00"), "reset", "-q", c.base, "--pathspec-from-file=-", "--pathspec-file-nul"); err != nil {
			return "", nil, err
		}
	}
	if err := d.forgetIgnored(ctx, c); err != nil {
		return "", nil, err
	}
	out, err := d.git(ctx, c, nil, "write-tree")
	if len(leftOut) > mostLeftOut {
		leftOut = append(leftOut[:mostLeftOut], fmt.Sprintf("and %d more", len(leftOut)-mostLeftOut))
	}
	return strings.TrimSpace(string(out)), leftOut, err
}

func (c *checkout) replaced(dir string) bool {
	if dir == "." {
		return false
	}
	info, err := c.files.Lstat(dir)
	return err == nil && !info.IsDir() || c.replaced(filepath.Dir(dir))
}

func (d *Daemon) forgetIgnored(ctx context.Context, c *checkout) error {
	raw, err := d.git(ctx, c, nil, "ls-files", "-z", "--cached", "--ignored", "--exclude-standard")
	if err != nil || len(raw) == 0 {
		return err
	}
	ignored := map[string]bool{}
	for _, p := range split(raw) {
		ignored[p] = true
	}
	added, err := d.git(ctx, c, nil, "diff-index", "--cached", "--diff-filter=A", "--name-only", "-z", c.base)
	if err != nil {
		return err
	}
	var gone []string
	for _, p := range split(added) {
		if ignored[p] {
			gone = append(gone, p)
		}
	}
	if len(gone) == 0 {
		return nil
	}
	_, err = d.git(ctx, c, []byte(strings.Join(gone, "\x00")+"\x00"), "update-index", "-z", "--force-remove", "--stdin")
	return err
}

func (d *Daemon) snapshot(ctx context.Context, name string) (c *checkout, out sandbox.Packed, err error) {
	d.mu.Lock()
	c = d.checkouts[name]
	d.mu.Unlock()
	if c == nil {
		return nil, out, fail(sandbox.NotFound, "there is no checkout %q", name)
	}
	c.recording.Lock()
	defer c.recording.Unlock()
	err = d.withReserve(func() error {
		if out.Tree, out.LeftOut, err = d.record(ctx, c); err != nil {
			return err
		}
		out.Changed = out.Tree != c.tree
		if !out.Changed {
			return nil
		}
		commit, err := d.git(ctx, c, nil, "commit-tree", out.Tree, "-p", c.base, "-m", "Changes made in the sandbox")
		out.Commit = strings.TrimSpace(string(commit))
		return err
	})
	return c, out, err
}

func (d *Daemon) tree(ctx context.Context, in sandbox.Name) (sandbox.Tree, error) {
	_, out, err := d.snapshot(ctx, in.Name)
	return sandbox.Tree{Tree: out.Tree, Changed: out.Changed}, err
}

func (d *Daemon) pack(w http.ResponseWriter, r *http.Request) {
	var in sandbox.Pack
	json.Unmarshal([]byte(r.URL.Query().Get("in")), &in)
	c, out, err := d.snapshot(r.Context(), in.Name)
	if err != nil {
		reply(w, nil, err)
		return
	}
	out.Same = out.Changed && out.Commit == in.Have
	raw, _ := json.Marshal(out)
	w.Header().Set(sandbox.AnswerHeader, base64.StdEncoding.EncodeToString(raw))
	w.Header().Set("Content-Type", "application/x-git-bundle")
	if !out.Changed || out.Same {
		return
	}
	fmt.Fprintf(w, "# v2 git bundle\n-%s \n%s %s\n\n", c.base, out.Commit, workRef)
	cmd := c.command(r.Context(), "pack-objects", "--revs", "--stdout", "-q")
	cmd.Stdin, cmd.Stdout = strings.NewReader(out.Commit+"\n^"+c.base+"\n"), w
	if _, err := run(cmd); err != nil {
		d.log.Error("the changes could not be packed", "error", err)
		panic(http.ErrAbortHandler)
	}
}

func (d *Daemon) restore(ctx context.Context, raw []byte, r *http.Request) (any, error) {
	var in sandbox.Restore
	if err := json.Unmarshal(raw, &in); err != nil || !objectName.MatchString(in.Commit) {
		return nil, fail(sandbox.Invalid, "the stored changes need their commit")
	}
	ctx = context.WithoutCancel(ctx)
	d.mu.Lock()
	c := d.checkouts[in.Name]
	d.mu.Unlock()
	if c == nil {
		return nil, fail(sandbox.NotFound, "there is no checkout %q", in.Name)
	}
	c.recording.Lock()
	defer c.recording.Unlock()
	if c.restored == in.Commit {
		return struct{}{}, nil
	}
	bundle, err := d.receive(r)
	if err != nil {
		return nil, err
	}
	defer os.Remove(bundle)
	if _, err := d.git(ctx, c, nil, "fetch", "-q", "--no-tags", bundle, "+"+workRef+":"+workRef); err != nil {
		return nil, err
	}
	if err := d.lend(c); err != nil {
		return nil, err
	}
	if _, err := d.asWorker(ctx, c.dir, "read-tree", "-m", "-u", "HEAD", in.Commit); err != nil {
		return nil, err
	}
	if err := c.takeIndex(); err != nil {
		return nil, err
	}
	if _, err := d.asWorker(ctx, c.dir, "reset", "-q", "--mixed"); err != nil {
		return nil, err
	}
	c.restored = in.Commit
	return struct{}{}, nil
}

func (d *Daemon) references(ctx context.Context, in sandbox.References) (sandbox.Referring, error) {
	out := sandbox.Referring{Files: []string{}}
	for _, name := range d.names() {
		d.mu.Lock()
		c := d.checkouts[name]
		d.mu.Unlock()
		raw, err := run(c.command(ctx, "grep", "-F", "-I", "-l", "-z", "-e", in.Text, c.base))
		if exit, ok := errors.AsType[*exec.ExitError](err); ok && exit.ExitCode() == 1 {
			continue
		}
		if err != nil {
			return out, err
		}
		for _, file := range split(raw) {
			file = strings.TrimPrefix(file, c.base+":")
			if sandbox.Generated(file) {
				continue
			}
			if out.Count++; len(out.Files) < mostReferences {
				out.Files = append(out.Files, name+"/"+file)
			}
		}
	}
	return out, nil
}

func (d *Daemon) dependency(ctx context.Context, raw []byte, r *http.Request) (any, error) {
	var in sandbox.Dependency
	if err := json.Unmarshal(raw, &in); err != nil || !hostName.MatchString(in.Host) || !projectPath.MatchString(in.Project) || strings.Contains(in.Project, "..") {
		return nil, fail(sandbox.Invalid, "a dependency needs the host and the path of its project")
	}
	ctx = context.WithoutCancel(ctx)
	bundle, err := d.receive(r)
	if err != nil {
		return nil, err
	}
	defer os.Remove(bundle)
	d.importing.Lock()
	defer d.importing.Unlock()
	name := in.Host + "/" + in.Project + ".git"
	deps := filepath.Join(d.root, ".git-deps")
	aside := ".incoming"
	for _, args := range [][]string{
		{"init", "-q", "--bare", "--template=", aside},
		{"-C", aside, "fetch", "-q", bundle, "+refs/*:refs/*"},
	} {
		if _, err := d.asWorker(ctx, deps, args...); err != nil {
			os.RemoveAll(filepath.Join(deps, aside))
			return nil, err
		}
	}
	if head, err := d.asWorker(ctx, deps, "-C", aside, "for-each-ref", "--count=1", "--format=%(refname)", "refs/heads"); err == nil && len(head) > 0 {
		d.asWorker(ctx, deps, "-C", aside, "symbolic-ref", "HEAD", strings.TrimSpace(string(head)))
	}
	root, err := os.OpenRoot(deps)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	parent := filepath.Dir(name)
	if err := errors.Join(root.MkdirAll(parent, 0o755), root.RemoveAll(name), root.Rename(aside, name)); err != nil {
		return nil, err
	}
	for at := parent; at != "."; at = filepath.Dir(at) {
		root.Lchown(at, d.worker, d.worker)
	}
	if d.provided == nil {
		d.provided = map[string][]string{}
	}
	urls := []string{"git@" + in.Host + ":" + in.Project + ".git", "ssh://git@" + in.Host + "/" + in.Project + ".git", "https://" + name}
	d.provided[filepath.Join(deps, name)] = urls
	return sandbox.Provided{URLs: urls}, d.configureGit()
}

func (d *Daemon) configureGit() error {
	var b strings.Builder
	b.WriteString("[user]\n\tname = Lumi\n\temail = lumi@example.invalid\n[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = *\n[protocol \"file\"]\n\tallow = always\n")
	fmt.Fprintf(&b, "[core]\n\texcludesFile = %q\n", d.hidden("excluded"))
	for _, at := range slices.Sorted(maps.Keys(d.provided)) {
		fmt.Fprintf(&b, "[url %q]\n", at)
		for _, url := range d.provided[at] {
			fmt.Fprintf(&b, "\tinsteadOf = %s\n", url)
		}
	}
	dir := filepath.Join(d.root, ".git-deps")
	aside := filepath.Join(dir, ".gitconfig-new")
	os.Remove(aside)
	return errors.Join(os.WriteFile(aside, []byte(b.String()), 0o644), os.Rename(aside, filepath.Join(dir, "gitconfig")))
}
