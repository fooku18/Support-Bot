//go:build linux

package depot_test

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegit"
	"lumi/internal/coding/depot"
	"lumi/internal/spec"
)

func login(context.Context) (string, string, error) { return fakegit.User, fakegit.Password, nil }

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestTheServerClonesWithItsLogin(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-2")
	git := fakegit.New(t)
	first := git.Project("group/app", map[string]string{"a.txt": "one"})
	d := &depot.Depot{Dir: t.TempDir()}
	remote := depot.Remote{URL: git.Address("group/app"), Login: login}
	base, err := d.Clone(t.Context(), remote, "main")
	must(t, err)
	if base.Commit != first || base.Branch != "main" {
		t.Fatalf("got %+v, want %s", base, first)
	}
	open, drop, err := d.Bundle(t.Context(), base)
	must(t, err)
	defer drop()
	r, err := open()
	must(t, err)
	raw, _ := io.ReadAll(r)
	r.Close()
	if !strings.HasPrefix(string(raw), "# v2 git bundle\n"+first+" refs/lumi/base\n") || strings.Contains(string(raw), fakegit.Password) {
		t.Errorf("the bundle starts with %q", raw[:min(len(raw), 120)])
	}
	if out, _ := exec.Command("grep", "-rl", "Authorization", d.Dir).Output(); len(out) > 0 {
		t.Errorf("the login is stored in %s", out)
	}
	second := git.Commit("group/app", "main", map[string]string{"a.txt": "two"})
	lost := &depot.Depot{Dir: t.TempDir()}
	if again, err := lost.Again(t.Context(), remote, "main", first); err != nil || again.Commit != first {
		t.Errorf("after the disk was lost the base is %+v, %v", again, err)
	}
	if now, err := d.Clone(t.Context(), remote, "main"); err != nil || now.Commit != second {
		t.Errorf("a later clone gives %+v, %v", now, err)
	}
	if _, err := d.Clone(t.Context(), remote, "none"); err == nil || !strings.Contains(err.Error(), `there is no branch "none"`) {
		t.Errorf("a missing branch gives %v", err)
	}
	packs, err := filepath.Glob(filepath.Join(d.Dir, "*", "objects", "pack"))
	if err != nil || len(packs) != 1 {
		t.Fatalf("the packs are in %q, %v", packs, err)
	}
	half := filepath.Join(packs[0], "tmp_pack_half")
	must(t, os.WriteFile(half, nil, 0o600))
	must(t, os.Truncate(half, 5<<30))
	git.Refuse(true)
	if _, err := d.Clone(t.Context(), remote, "main"); err == nil || !strings.Contains(err.Error(), "the project is larger than 4 GiB, the most a clone may have") {
		t.Errorf("a clone of more than 4 GiB gives %v", err)
	}
	if _, err := d.Clone(t.Context(), remote, "main"); err == nil || strings.Contains(err.Error(), fakegit.Password) || !strings.Contains(err.Error(), "could not read Username") {
		t.Errorf("a refused login gives %v", err)
	}
	git.Refuse(false)
	if _, err := os.Stat(half); err == nil {
		t.Error("half a pack stays and counts toward the size of the project")
	}
	if _, err := d.Clone(t.Context(), remote, "main"); err != nil {
		t.Errorf("a clone after one that failed gives %v", err)
	}
}

func TestACloneThatTakesTooLong(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-41")
	silent := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer silent.Close()
	defer silent.CloseClientConnections()
	d := &depot.Depot{Dir: t.TempDir()}
	_, err := d.Clone(t.Context(), depot.Remote{URL: silent.URL + "/group/app.git", Login: login, Longest: time.Second}, "main")
	if err == nil || err.Error() != "the project did not arrive within 1s, the longest a clone may take" {
		t.Errorf("a clone without an end gives %v", err)
	}
}

type forge struct {
	t      *testing.T
	git    *fakegit.Server
	depot  *depot.Depot
	base   depot.Base
	remote depot.Remote
}

func (f *forge) check(build string) (*depot.Work, error) {
	f.t.Helper()
	dir := f.t.TempDir()
	commit := f.git.Run(dir, "git clone -q http://"+fakegit.User+":"+fakegit.Password+"@"+strings.TrimPrefix(f.remote.URL, "http://")+" . ; base=$(git rev-parse HEAD)\n"+build+`
if [ -z "$commit" ]; then git add -A; commit=$(git commit-tree $(git write-tree) -p $base -m work); fi
ref=${ref:-refs/lumi/work}
git update-ref $ref $commit
if [ -z "$raw" ]; then
(printf '# v2 git bundle\n-%s \n%s %s\n\n' $base $commit $ref; printf '%s\n^%s\n' $commit $base | git pack-objects --revs --stdout -q) > ../work.bundle
fi
echo $commit`)
	commit = commit[strings.LastIndex(commit, "\n")+1:]
	bundle, err := os.ReadFile(filepath.Join(dir, "..", "work.bundle"))
	must(f.t, err)
	os.Remove(filepath.Join(dir, "..", "work.bundle"))
	w, err := f.depot.Check(f.t.Context(), f.base, bundle, commit)
	if err == nil {
		f.t.Cleanup(func() { w.Close() })
	}
	return w, err
}

func TestOnlyTheChangeIsSent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-25")
	git := fakegit.New(t)
	files := map[string]string{}
	for i := range 300 {
		files[fmt.Sprintf("dir%d/file%d", i%20, i)] = strings.Repeat(rand.Text(), 40)
	}
	git.Project("group/app", files)
	for i := range 20 {
		git.Commit("group/app", "main", map[string]string{fmt.Sprintf("dir%d/old", i): strings.Repeat(rand.Text(), 40)})
	}
	f := &forge{t: t, git: git, depot: &depot.Depot{Dir: t.TempDir()}, remote: depot.Remote{URL: git.Address("group/app"), Login: login}}
	var err error
	f.base, err = f.depot.Clone(t.Context(), f.remote, "main")
	must(t, err)
	w, err := f.check("echo mine > dir1/file1; echo new > dir3/new")
	must(t, err)
	target := git.Commit("group/app", "main", map[string]string{"dir1/file1": "changed on main", "dir2/file2": "changed on main too"})
	own, into, err := w.Look(t.Context(), f.remote, "work", "main")
	if err != nil || own.Commit != "" || into.Commit != target {
		t.Fatalf("GitLab has %+v and %+v, %v", own, into, err)
	}
	commit, err := w.Make(t.Context(), w.Base, "My change", depot.Person{Name: "Bot", Email: "bot@example.com"})
	must(t, err)
	must(t, w.Push(t.Context(), f.remote, "work", "", commit))
	if git.Received > 1500 {
		t.Errorf("the push of two small files took %d bytes", git.Received)
	}
	if files, err := w.Conflicts(t.Context(), into, commit); err != nil || fmt.Sprint(files) != "[dir1/file1]" {
		t.Errorf("the conflicts are %v, %v", files, err)
	}
	if err := w.Push(t.Context(), f.remote, "work", "", commit); err != nil {
		t.Errorf("the same push again gives %v", err)
	}
	git.Commit("group/app", "work", map[string]string{"theirs": "x"})
	err = w.Push(t.Context(), f.remote, "work", commit, w.Commit)
	if no, ok := errors.AsType[*depot.NotPushed](err); !ok || !no.Moved {
		t.Errorf("a push over the commit of a person gives %v", err)
	}
	if own, _, err := w.Look(t.Context(), f.remote, "work", "main"); err != nil || own.Author != "a" || own.Title != "change work" {
		t.Errorf("the commit of the person is %+v, %v", own, err)
	}
}

func line(s string) string { return fmt.Sprintf("%04x%s", len(s)+4, s) }

func TestOnlyARefusalCountsAsOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-22")
	report := func(lines string) string { return line("\x01"+line("unpack ok\n")+lines+"0000") + "0000" }
	whole := func(text string) func([]byte) ([]byte, bool) {
		return func([]byte) ([]byte, bool) { return []byte(text), false }
	}
	broken := func(text string) func([]byte) ([]byte, bool) {
		return func([]byte) ([]byte, bool) { return []byte(text), true }
	}
	for name, c := range map[string]struct {
		answer  func([]byte) ([]byte, bool)
		refused bool
	}{
		"rejected":                       {whole(report(line("ng refs/heads/work pre-receive hook declined\n"))), true},
		"nothing":                        {whole(""), false},
		"no word about the branch":       {whole(report("")), false},
		"half of it":                     {func(raw []byte) ([]byte, bool) { return raw[:len(raw)/2], true }, false},
		"a hook that names a status":     {broken(line("\x02The old API returned error: 403, HTTP 403\n")), false},
		"a hook that names a login":      {broken(line("\x02Authentication failed for the mirror\n")), false},
		"a hook that sounds like Git":    {broken(line("\x02! [rejected] work\n")), false},
		"a hook, and nothing afterwards": {whole(line("\x02HTTP 403\n") + "0000"), false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			git := fakegit.New(t)
			git.Project("group/app", map[string]string{"a.txt": "one"})
			f := &forge{t: t, git: git, depot: &depot.Depot{Dir: t.TempDir()}, remote: depot.Remote{URL: git.Address("group/app"), Login: login}}
			var err error
			f.base, err = f.depot.Clone(t.Context(), f.remote, "main")
			must(t, err)
			w, err := f.check("echo two > a.txt")
			must(t, err)
			commit, err := w.Make(t.Context(), w.Base, "My change", depot.Person{Name: "Bot", Email: "bot@example.com"})
			must(t, err)
			git.SetAnswer(c.answer)
			err = w.Push(t.Context(), f.remote, "work", "", commit)
			if _, refused := errors.AsType[*depot.NotPushed](err); err == nil || refused != c.refused {
				t.Errorf("the push of a commit that arrived gives %v", err)
			}
			if git.Head("group/app", "work") != commit {
				t.Error("the commit did not arrive")
			}
		})
	}
}

func named(directory string) string {
	return `tree=$(printf '100644 blob %s\tconfig\n' $(echo hook | git hash-object -w --stdin) | git mktree); all=$(printf '040000 tree %s\t` + directory + `\n' $tree | git mktree); commit=$(git commit-tree $all -p $base -m work)`
}

func TestOnlyAChangeOfFilesComesBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-18", "SBX-19")
	git := fakegit.New(t)
	git.Project("group/app", map[string]string{"a.txt": "one", "dir/b.txt": "two", "old": "x"})
	f := &forge{t: t, git: git, depot: &depot.Depot{Dir: t.TempDir()}, remote: depot.Remote{URL: git.Address("group/app"), Login: login}}
	var err error
	f.base, err = f.depot.Clone(t.Context(), f.remote, "main")
	must(t, err)
	w, err := f.check("echo two > a.txt; rm old; echo new > 'dir/ü n.sh'; chmod +x dir/*.sh; ln -s ../a.txt dir/link; mkdir -p dir/c; ln -s ./../../dir/b.txt dir/c/up")
	must(t, err)
	got := ""
	for _, c := range w.Changes {
		got += fmt.Sprintf("%s %s %s\n", c.Kind, c.Mode, c.Path)
	}
	if want := "changed 100644 a.txt\nadded 120000 dir/c/up\nadded 120000 dir/link\nadded 100755 dir/ü n.sh\ndeleted 000000 old\n"; got != want {
		t.Errorf("the change is\n%swant\n%s", got, want)
	}
	if out, err := exec.Command("git", "--git-dir="+w.Dir, "show", w.Commit+":a.txt").Output(); err != nil || string(out) != "two\n" {
		t.Errorf("the work holds %q, %v", out, err)
	}
	for name, c := range map[string]struct{ build, reason string }{
		"absolute link":     {"ln -s /etc/passwd dir/link", "leads out of the project"},
		"link upwards":      {"ln -s ../../x dir/link", "leads out of the project"},
		"link over a link":  {"ln -s .. dir/up; ln -s dir/up/../x away", "goes back up"},
		"link into git":     {"ln -s ../.git/config dir/link", "leads out of the project"},
		"submodule":         {"git init -q sub; git -C sub commit -q --allow-empty -m x; git add sub 2>/dev/null", "a submodule"},
		"git directory":     {named(".GIT"), "hasDotgit"},
		"git on a Mac":      {named(".g\u200cit"), "hasDotgit"},
		"git on Windows":    {named("git~1"), "hasDotgit"},
		"linked submodules": {`commit=$(git commit-tree $(printf '120000 blob %s\t.gitmodules\n' $(printf a.txt | git hash-object -w --stdin) | git mktree) -p $base -m work)`, "gitmodulesSymlink"},
		"long link":         {`commit=$(git commit-tree $(printf '120000 blob %s\tl\n' $(head -c 5000 /dev/zero | tr '\0' x | git hash-object -w --stdin) | git mktree) -p $base -m work)`, "holds 5000 bytes"},
		"endless tree":      {`tree=$(printf '100644 blob %s\tf\n' $(echo x | git hash-object -w --stdin) | git mktree); for i in $(seq 12); do tree=$(for j in 0 1 2 3 4 5 6 7 8 9; do printf '040000 tree %s\t%s\n' $tree $j; done | git mktree); done; commit=$(git commit-tree $tree -p $base -m work)`, "damaged"},
		"missing file":      {`raw=1; tree=$(printf '100644 blob %040d\tf\n' 7 | git mktree --missing); commit=$(git commit-tree $tree -p $base -m work); (printf '# v2 git bundle\n-%s \n%s refs/lumi/work\n\n' $base $commit; printf '%s\n%s\n' $commit $tree | git pack-objects --stdout -q) > ../work.bundle`, "damaged"},
		"newline in a name": {`echo x > $'a\nb'`, "control characters"},
		"another base":      {"git commit -q --allow-empty -m between; git add -A; commit=$(git commit-tree HEAD^{tree} -p HEAD -m work)", "not one step on the known base"},
		"another ref":       {"echo x > y; ref=refs/heads/main2", "more than one change"},
		"huge file":         {"head -c 17000000 /dev/zero > zero", "zero has 16 MiB"},
		"many files":        {"mkdir many; cd many; seq 10001 | xargs touch; cd ..", "10001 files"},
		"cut data":          {`raw=1; echo x > y; git add -A; commit=$(git commit-tree $(git write-tree) -p $base -m work); (printf '# v2 git bundle\n-%s \n%s refs/lumi/work\n\n' $base $commit; printf '%s\n^%s\n' $commit $base | git pack-objects --revs --stdout -q | head -c 80) > ../work.bundle`, "damaged"},
	} {
		_, err := f.check(c.build)
		if no, ok := errors.AsType[*depot.Refused](err); !ok || !strings.Contains(no.Reason, c.reason) {
			t.Errorf("%s: got %v, want %q", name, err, c.reason)
		}
	}
}
