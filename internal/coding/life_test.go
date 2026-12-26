//go:build linux

package coding_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/boxes"
	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/internal/coding"
	"lumi/internal/coding/box"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func (b *bench) name() string {
	b.T.Helper()
	var name string
	b.Must(b.DB.QueryRow(context.Background(), "select name from sandboxes where conversation_id = $1", b.run.ConversationID).Scan(&name))
	return name
}

func (b *bench) names() []string {
	all, _ := b.boxes.List(context.Background())
	return all
}

func TestChangesOutliveTheirSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-16", "SBX-17", "SBX-19", "SBX-25")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n", "old.txt": "x\n", "docs/d.txt": "d\n", "lib/x.txt": "x\n", "lib/y.txt": "y\n", ".gitignore": "ignored\n", "run.sh": "echo\n"})
	b.project("group/api", map[string]string{"b.txt": "b\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.use("clone_repository", object{"project": "group/api"})
	b.use("exec", object{"project": "app", "command": `rm old.txt; rm -r docs lib; echo d > docs; ln -s new lib; echo two > a.txt; mkdir -p new; echo n | tee "new/ü 1.txt" > new/x.txt; ln -s ../a.txt new/link; chmod +x run.sh; echo i > ignored; head -c 17000000 /dev/zero > huge.bin; git config core.hooksPath /tmp; git add -A`})
	first := b.name()
	b.end()
	b.Clock.Advance(50 * time.Minute)
	b.svc.Sweep(t.Context())
	if got := b.names(); !slices.Equal(got, []string{first}) {
		t.Errorf("after 50 minutes the sandboxes are %q", got)
	}
	b.Clock.Advance(15 * time.Minute)
	b.svc.Sweep(t.Context())
	if got := b.names(); len(got) > 0 {
		t.Errorf("an idle sandbox stays: %q", got)
	}
	b.Must(os.RemoveAll(b.depot.Dir))
	b.again()
	b.start()
	out := b.use("exec", object{"project": "app", "command": `git status --short; cat a.txt new/link; stat -c %a run.sh; ls; git log --oneline | wc -l`})
	b.contains(out, "This is a new sandbox: the previous one is gone (it was not used for an hour)", "Run the repositories' setup again.", "huge.bin (16 MiB)",
		" M a.txt\n D docs/d.txt\n D lib/x.txt\n D lib/y.txt\n D old.txt\n M run.sh\n?? docs\n?? lib\n?? new/\ntwo\ntwo\n755\na.txt\ndocs\nlib\nnew\nrun.sh\n1\n")
	if strings.Contains(out, "later changes are lost") {
		t.Errorf("the model reads that stored changes are lost: %s", out)
	}
	if out := b.use("read_file", object{"path": "api/b.txt"}); strings.Contains(out, "new sandbox") {
		t.Errorf("the model is told twice: %s", out)
	}
	b.sh2("app", "git checkout -q . && git clean -qfd")
	b.end()
	b.Clock.Advance(2 * time.Hour)
	b.svc.Sweep(t.Context())
	b.again()
	b.contains(b.use("exec", object{"project": "app", "command": "git status --short; cat a.txt"}), "\none\n")
	b.end()
	b.Clock.Advance(2 * time.Hour)
	b.svc.Sweep(t.Context())
	b.Clock.Advance(30 * 24 * time.Hour)
	b.svc.Sweep(t.Context())
	var left int
	b.Must(b.DB.QueryRow(t.Context(), "select count(*) from checkouts").Scan(&left))
	if left != 0 {
		t.Errorf("%d checkouts are kept for longer than 30 days", left)
	}
}

func (b *bench) sh2(project, command string) string {
	b.T.Helper()
	return b.use("exec", object{"project": project, "command": command})
}

func TestALongRunIsStoredOnTheWay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-16")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("echo two > a.txt")
	b.svc.Sweep(t.Context())
	b.box().Kill()
	b.contains(b.sh("cat a.txt"), "new sandbox", "later changes are lost", "\none\n")
	b.sh("echo three > a.txt")
	b.Clock.Advance(6 * time.Minute)
	b.svc.Sweep(t.Context())
	b.box().Kill()
	b.contains(b.sh("cat a.txt"), "new sandbox", "\nthree\n")
}

func TestChangesThatCannotBeStoredAreTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-19")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("mkdir many; cd many; seq 10001 | xargs touch")
	b.end()
	b.again()
	b.contains(b.sh("rm -r many; for i in 1 2 3; do head -c 15000000 /dev/urandom > part$i; done; echo two > a.txt"), "The changes of app are not stored", "10001 files are new or changed")
	b.end()
	b.again()
	b.contains(b.sh("rm part*"), "The changes of app are not stored", "more than 32 MiB")
	b.end()
	b.again()
	if out := b.sh("true"); strings.Contains(out, "not stored") {
		t.Errorf("the model is told again: %s", out)
	}
	b.box().Kill()
	b.contains(b.sh("cat a.txt"), "\ntwo\n")
}

type answered struct {
	tool.Result
	err error
}

func (b *bench) begin(ctx context.Context, key, name string, in object) chan answered {
	out := make(chan answered, 1)
	go func() {
		result, err := b.try(ctx, key, name, in)
		out <- answered{result, err}
	}()
	return out
}

func (b *bench) appears(p string) {
	b.T.Helper()
	at := filepath.Join(b.box().Root, p)
	rig.Eventually(b.T, p, func() bool { _, err := os.Stat(at); return err == nil })
}

func TestACommandGoesOnWhileTheServerRestarts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-20")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	ctx, crash := context.WithCancel(t.Context())
	in := object{"command": "echo run >> ran; until [ -e go ]; do sleep 0.05; done; echo finished"}
	first := b.begin(ctx, "7:toolu", "exec", in)
	b.appears("app/ran")
	crash()
	if a := <-first; !errors.Is(a.err, context.Canceled) {
		t.Fatalf("the interrupted call gives %+v", a)
	}
	b.start()
	b.svc.Sweep(t.Context())
	second := b.begin(t.Context(), "7:toolu", "exec", in)
	b.Must(os.WriteFile(filepath.Join(b.box().Root, "app/go"), nil, 0o644))
	if a := <-second; a.err != nil || !strings.Contains(a.Text, "The command succeeded") || !strings.HasSuffix(a.Text, "\nfinished\n") {
		t.Errorf("after the restart the call gives %+v", a)
	}
	if got := b.file("app/ran"); got != "run\n" {
		t.Errorf("the command ran again: %q", got)
	}
	edit := object{"path": "app/a.txt", "old_string": "one", "new_string": "one one"}
	for range 2 {
		out, err := b.try(t.Context(), "8:toolu", "edit_file", edit)
		if err != nil || out.Text != "Replaced 1 occurrence in app/a.txt (lines 1)" {
			t.Errorf("the edit gives %+v, %v", out, err)
		}
	}
	third := b.begin(t.Context(), "9:toolu", "exec", object{"command": "echo x > begun; sleep 5"})
	b.appears("app/begun")
	b.box().Kill()
	<-third
	b.start()
	if out, err := b.try(t.Context(), "9:toolu", "exec", object{"command": "echo x > begun; sleep 5"}); err != nil || !strings.Contains(out.Text, "The command was cut off with its sandbox") {
		t.Errorf("a command whose sandbox is gone too gives %+v, %v", out, err)
	}
}

func TestCancelingEndsTheCommand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-21")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.contains(b.use("start_process", object{"command": "touch server; sleep 7301"}), "Started process p1 in app.")
	for _, restarted := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		call := b.begin(ctx, b.key(), "exec", object{"command": "touch begun; sleep 7302"})
		b.appears("app/begun")
		b.over()
		cancel()
		<-call
		if restarted {
			b.start()
			b.svc.Sweep(t.Context())
		} else {
			b.end()
		}
		if alive("7302") || !alive("7301") {
			t.Errorf("restarted %v: the command lives %v, the process in the background %v", restarted, alive("7302"), alive("7301"))
		}
		b.again()
		b.sh("rm begun")
	}
	b.contains(b.use("stop_process", object{"id": "p1"}), "Process p1 was stopped.")
}

func alive(seconds string) bool {
	entries, _ := os.ReadDir("/proc")
	return slices.ContainsFunc(entries, func(e os.DirEntry) bool {
		line, _ := os.ReadFile("/proc/" + e.Name() + "/cmdline")
		return strings.HasPrefix(string(line), "sleep\x00"+seconds)
	})
}

func TestASandboxThatDiesDuringACommand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-22")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("echo two > a.txt")
	b.end()
	b.again()
	call := b.begin(t.Context(), b.key(), "exec", object{"command": "touch begun; echo three > a.txt; sleep 60"})
	b.appears("app/begun")
	b.Clock.Advance(6 * time.Minute)
	b.box().Kill()
	b.svc.Sweep(t.Context())
	if a := <-call; a.err != nil || !strings.Contains(a.Text, "The command was cut off: the sandbox is gone (its daemon ended)") {
		t.Fatalf("the model reads %+v", a)
	}
	b.contains(b.sh("cat a.txt"), "This is a new sandbox", "\ntwo\n")
}

func TestSandboxesNobodyKnowsAreRemoved(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-23")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	kept := b.name()
	b.exec("insert into conversations (team_id, channel_id, thread_ts) values ('T0E2E', 'C0E2EC0001', '1.1')")
	b.Must(b.boxes.Create(t.Context(), spare("lumi-orphan")))
	b.start()
	b.svc.Sweep(t.Context())
	if got := b.names(); !slices.Equal(got, []string{kept}) {
		t.Errorf("the sandboxes are %q, want only %q", got, kept)
	}
}

func TestAProjectTheChannelLosesClosesTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-24")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.project("group/api", map[string]string{"b.txt": "b\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.use("clone_repository", object{"project": "group/api"})
	b.end()
	b.forge.close("group/api", coding.ErrUnreadable)
	b.again()
	b.refused("read_file", object{"path": "app/a.txt"}, "is closed: it holds group/api, which this channel can no longer read")
	b.refused("clone_repository", object{"project": "group/app"}, "is closed")
	b.forge.close("group/api", errors.New("GitLab does not answer"))
	b.refused("read_file", object{"path": "app/a.txt"}, "is not known: GitLab does not answer")
	b.forge.close("group/api", nil)
	b.contains(b.use("read_file", object{"path": "app/a.txt"}), "one")
	b.svc.Ended(t.Context(), b.run)
	b.svc.Wait()
	b.forge.close("group/app", coding.ErrUnreadable)
	b.refused("read_file", object{"path": "app/a.txt"}, "is closed: it holds group/app, which this channel can no longer read")
}

func TestChangesThatCannotBeStoredNowKeepTheirSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-25")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.end()
	b.Clock.Advance(2 * time.Hour)
	b.svc.Sweep(t.Context())
	b.Clock.Advance(3 * 24 * time.Hour)
	b.again()
	b.sh("echo two > a.txt")
	kept := b.name()
	b.Must(os.RemoveAll(b.depot.Dir))
	b.forge.close("group/app", errors.New("GitLab does not answer"))
	b.end()
	for range 11 {
		b.Clock.Advance(2 * time.Hour)
		b.svc.Sweep(t.Context())
		if got := b.names(); !slices.Equal(got, []string{kept}) {
			t.Fatalf("the sandboxes are %q, want %q until its changes are stored", got, kept)
		}
	}
	b.Clock.Advance(3 * time.Hour)
	b.svc.Sweep(t.Context())
	if got := b.names(); len(got) > 0 {
		t.Errorf("after more than a day the sandboxes are %q", got)
	}
	b.forge.close("group/app", nil)
	b.again()
	b.contains(b.sh("cat a.txt"), "its changes could not be stored for a day", "\none\n")
}

func TestThePlaceOfTheOldestIdleSandboxIsTaken(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-26")
	b := newBench(t)
	b.most = 2
	b.start()
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	type work struct {
		bench
		name string
	}
	var all []work
	open := func() {
		b.use("clone_repository", object{"project": "group/app"})
		b.sh(fmt.Sprintf("echo %d > a.txt", len(all)))
		all = append(all, work{*b, b.name()})
		b.Clock.Advance(time.Minute)
	}
	open()
	b.request()
	open()
	b.end()
	b.request()
	open()
	if got := b.names(); len(got) != 2 || slices.Contains(got, all[1].name) || !slices.Contains(got, all[0].name) {
		t.Errorf("the sandboxes are %q, want %q and a new one", got, all[0].name)
	}
	b.request()
	b.refused("clone_repository", object{"project": "group/app"}, "all 2 sandboxes are in use by other threads right now. Try again in a few minutes, or tell the user that the work has to wait")
	first := all[0].bench
	first.end()
	b.use("clone_repository", object{"project": "group/app"})
	second := all[1].bench
	b.end()
	second.again()
	second.contains(second.sh("cat a.txt"), "another thread needed its place", "\n1\n")
}

func TestASandboxThatDoesNotStart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-33")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.boxes.Stuck = "the image cannot be pulled"
	ctx, stop := context.WithTimeout(t.Context(), patience.For(20*time.Second))
	defer stop()
	var clock sync.WaitGroup
	clock.Go(func() {
		for ctx.Err() == nil {
			time.Sleep(100 * time.Millisecond)
			b.Clock.Advance(time.Minute)
		}
	})
	if out, err := b.try(ctx, b.key(), "clone_repository", object{"project": "group/app"}); err != nil || !strings.Contains(out.Text, "the sandbox did not start: it is not ready in time: the image cannot be pulled") {
		t.Errorf("the model reads %+v, %v", out, err)
	}
	stop()
	clock.Wait()
	if got := b.names(); len(got) > 0 {
		t.Errorf("the sandbox stays: %q", got)
	}
	b.boxes.Stuck = ""
	b.boxes.Broken = errors.New("no space for another container")
	b.refused("clone_repository", object{"project": "group/app"}, "no space for another container")
	b.boxes.Broken = nil
	stuck := b.cache()
	b.use("clone_repository", object{"project": "group/app"})
	if b.cache() == stuck {
		t.Error("the next sandbox gets the cache of the one that did not start")
	}
}

type steered struct {
	*boxes.Processes
	instead atomic.Pointer[box.Found]
}

func (s *steered) Look(ctx context.Context, name string) (box.Found, error) {
	found, err := s.Processes.Look(ctx, name)
	if instead := s.instead.Load(); instead != nil && found.State == box.Running {
		return *instead, err
	}
	return found, err
}

func steer(t *testing.T) (*bench, *steered) {
	t.Helper()
	hosts := &steered{Processes: boxes.New(t)}
	b := benchOn(t, hosts)
	b.boxes = hosts.Processes
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	return b, hosts
}

func TestASandboxOfAnotherVersionIsRefusedAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-38")
	b, hosts := steer(t)
	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"protocol":7}`) }))
	defer old.Close()
	hosts.instead.Store(&box.Found{State: box.Running, Address: old.URL})
	const both = "its image speaks version 7 and this server version 2; deploy both from the same tag"
	b.refused("clone_repository", object{"project": "group/app"}, "the sandbox did not start: "+both)
	b.contains(b.Logged(), both)
	if got := b.names(); len(got) > 0 || len(b.boxes.Made) != 1 {
		t.Errorf("%d sandboxes were made and %q stay", len(b.boxes.Made), got)
	}
}

func TestASlowStartIsShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-39")
	b, hosts := steer(t)
	b.use("clone_repository", object{"project": "group/app"})
	first := b.name()
	b.box().Kill()
	hosts.instead.Store(&box.Found{State: box.Starting})
	call := b.begin(t.Context(), b.key(), "exec", object{"command": "cat a.txt"})
	rig.Eventually(t, "a second sandbox", func() bool {
		all := b.names()
		return len(all) == 1 && all[0] != first && all[0] == b.name()
	})
	b.Clock.Advance(8 * time.Second)
	time.Sleep(200 * time.Millisecond)
	if got := b.lines.String(); got != "" {
		t.Errorf("after 8 seconds the status says %q", got)
	}
	b.Clock.Advance(3 * time.Second)
	line := b.run.ID + ": Starting the sandbox…"
	rig.Eventually(t, "the status line", func() bool { return b.lines.String() == line })
	hosts.instead.Store(nil)
	if a := <-call; a.err != nil || !strings.Contains(a.Text, "one\n") {
		t.Errorf("the command gives %+v", a)
	}
	if got := b.lines.String(); got != line+" over" {
		t.Errorf("the status says %q", got)
	}
}

var smallDisk sync.Mutex

func onASmallDisk(t *testing.T) *bench {
	t.Helper()
	smallDisk.Lock()
	t.Cleanup(smallDisk.Unlock)
	b := newBench(t)
	b.boxes.Parent = "/dev/shm"
	return b
}

func TestTheDiskOfASandboxIsFull(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-29")
	b := onASmallDisk(t)
	b.project("group/app", map[string]string{"a.txt": "one\n", ".gitignore": "junk\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("echo two > a.txt; head -c 100000 /dev/urandom > new.bin")
	b.contains(b.sh("cat /dev/zero > junk; true"), "No space left on device")
	b.refused("write_file", object{"path": "app/b.txt", "content": strings.Repeat("x", 1<<20)}, "the disk of the sandbox is full. Free space with `docker system prune -af`")
	b.end()
	b.box().Kill()
	b.again()
	b.contains(b.sh("cat a.txt; stat -c %s new.bin"), "\ntwo\n100000\n")
}

func (b *bench) cache() string {
	b.T.Helper()
	made := b.boxes.Made
	return made[len(made)-1].Cache
}

func TestPackagesAreKeptForTheProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-30")
	b := newBench(t)
	for _, name := range []string{"app", "api", "web"} {
		b.project("group/"+name, map[string]string{"a.txt": "one\n"})
	}
	clone := func(projects ...string) string {
		for _, p := range projects {
			b.use("clone_repository", object{"project": "group/" + p})
		}
		return b.cache()
	}
	close := func() {
		b.end()
		b.Clock.Advance(2 * time.Hour)
		b.svc.Sweep(t.Context())
		b.request()
	}
	first := clone("app")
	b.sh("mkdir -p $npm_config_cache; echo package > $npm_config_cache/p")
	b.request()
	second := clone("app")
	if second == first {
		t.Error("two sandboxes share a cache")
	}
	b.exec("update runs set state = 'done'")
	close()
	b.exec("update sandbox_caches set used_at = used_at - interval '1 hour' where name = $1", second)
	if other := clone("web"); other == first {
		t.Error("another project gets the cache")
	}
	close()
	if again := clone("app", "api"); again != first {
		t.Errorf("the next sandbox has the cache %q, want %q", again, first)
	}
	b.contains(b.use("exec", object{"project": "app", "command": "cat $npm_config_cache/p"}), "\npackage\n")
	close()
	b.forge.close("group/api", coding.ErrUnreadable)
	if other := clone("app"); other == first {
		t.Error("a channel that cannot read a project gets the packages it brought")
	}
	b.end()
	b.Clock.Advance(8 * 24 * time.Hour)
	b.svc.Sweep(t.Context())
	if len(b.boxes.Caches) > 0 {
		t.Errorf("after 8 days the caches %v are left", b.boxes.Caches)
	}
}
