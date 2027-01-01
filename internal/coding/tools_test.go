//go:build linux

package coding_test

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegit"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func draft(thread, text string) fakeslack.Draft {
	return fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: thread, Text: text}
}

func TestTheToolsOfAStage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-1")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	offered := func() []string {
		all, err := b.svc.Offer(t.Context(), b.run, channel)
		b.Must(err)
		var names []string
		for _, one := range all.Tools {
			names = append(names, one.Name)
		}
		slices.Sort(names)
		return names
	}
	b.exec("update plans set confirmed_at = null")
	if got := strings.Join(offered(), " "); got != "clone_repository find_references grep list_files offer_change propose_plan read_file" {
		t.Errorf("reading has %s", got)
	}
	b.contains(b.use("clone_repository", object{"project": "group/app"}), "cloned group/app (project gitlab.example.com:100) into app/ from main at ")
	b.refused("write_file", object{"path": "app/a.txt", "content": "two"}, "no tool named")
	b.refused("exec", object{"command": "true"}, "no tool named")
	b.contains(b.use("read_file", object{"path": "app/a.txt"}), "     1→one")
	b.exec("update plans set confirmed_at = now()")
	b.connect("")
	if got := offered(); len(got) > 0 {
		t.Errorf("a channel without GitLab has %s", got)
	}
	b.refused("read_file", object{"path": "app/a.txt"}, "no tool named")
	b.connect(b.gitlab)
	b.contains(b.use("write_file", object{"path": "app/a.txt", "content": "two"}), "Wrote 3 bytes to app/a.txt")
}

func TestCloningAProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-2")
	b := newBench(t)
	first := b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.project("other/app", map[string]string{"b.txt": "b\n"})
	b.forge.git.Commit("group/app", "release/1", map[string]string{"r.txt": "r\n"})
	b.contains(b.use("clone_repository", object{"project": "group/app"}), "cloned group/app (project gitlab.example.com:100) into app/ from main at "+first[:12]+" (default branch main)")
	b.contains(b.sh("git log --format=%H; git rev-parse --abbrev-ref HEAD origin/HEAD; git status --short; git remote -v; env; cat .git/config"), first+"\nmain\norigin/main\norigin\thttp://")
	if out := b.sh("env; cat .git/config; cat ~/.gitconfig 2>/dev/null; true"); strings.Contains(out, fakegit.Password) {
		t.Errorf("the login reached the sandbox: %s", out)
	}
	b.forge.git.Commit("group/app", "main", map[string]string{"a.txt": "two\n"})
	b.contains(b.use("clone_repository", object{"project": "100", "ref": "main"}), "already cloned group/app", first[:12])
	b.refused("clone_repository", object{"project": "group/app", "ref": "release/1"}, "this thread cannot change its base")
	b.contains(b.use("clone_repository", object{"project": "other/app"}), "into other-app/")
	b.refused("exec", object{"command": "true"}, "this thread has the checkouts app, other-app")
	b.contains(b.use("exec", object{"command": "cat b.txt", "project": "other/app"}), "other/app exit=0", "b\n")
	b.refused("clone_repository", object{"project": "group/none"}, "not readable with this channel's GitLab access")
	b.project("group/lib", map[string]string{"c.txt": "c\n"})
	b.forge.git.In("group/lib", "git tag v1 main")
	for _, ref := range []string{"v1", b.forge.git.Head("group/lib", "main")} {
		b.refused("clone_repository", object{"project": "group/lib", "ref": ref}, fmt.Sprintf("there is no branch %q in this project", ref))
	}
	b.forge.git.Commit("group/lib", "support-agent/0123456789abcdef", map[string]string{"c.txt": "theirs\n"})
	b.refused("clone_repository", object{"project": "group/lib", "ref": "support-agent/0123456789abcdef"}, "holds the change of another thread of this bot, and no change is based on it")
}

func TestACloneSaysWhatTheTokenLacks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-36")
	s := newShop(t)
	s.project("group/lib", map[string]string{"c.txt": "c\n"})
	s.hub.SetToken(fakegit.Password, "read_api")
	s.forge.git.Refuse(true)
	const lacks = "lacks the scope read_repository (or api), without which nothing can be cloned. An administrator has to enter a token that has it"
	s.refused("clone_repository", object{"project": "group/lib"}, lacks)
	s.refused("provide_git_dependency", object{"project": "group/lib"}, lacks)
	s.hub.SetToken(fakegit.Password, "read_api", "read_repository")
	s.refused("clone_repository", object{"project": "group/lib"}, "could not read Username")
	s.forge.git.Refuse(false)
	s.contains(s.use("clone_repository", object{"project": "group/lib"}), "cloned group/lib")
}

func TestAThreadHasTenCheckouts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-41")
	b := newBench(t)
	for i := range 11 {
		project := fmt.Sprintf("group/app%d", i)
		b.project(project, map[string]string{"a.txt": "one\n"})
		if i < 10 {
			b.use("clone_repository", object{"project": project})
		} else {
			b.refused("clone_repository", object{"project": project}, "this thread has 10 checkouts already, which is the most")
		}
	}
}

func TestACloneThatFailsLeavesNothingBehind(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-2")
	b := onASmallDisk(t)
	b.project("group/app", map[string]string{"a.txt": "one\n", ".gitignore": "junk\n"})
	b.project("group/api", map[string]string{"b.txt": strings.Repeat("b\n", 1<<20)})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("cat /dev/zero > junk; true")
	b.refused("clone_repository", object{"project": "group/api"}, "")
	b.contains(b.sh("rm junk; cat a.txt"), "\none\n")
	b.contains(b.use("clone_repository", object{"project": "group/api"}), "cloned group/api (project gitlab.example.com:101) into api/")
}

func TestReadingAndEditingFiles(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-3")
	b := newBench(t)
	b.project("group/app", map[string]string{"src/a.go": "package a\n\nfunc One() int {\n\treturn 1\n}\n", "src/b.go": "package a\n", ".gitignore": "dist\n", "crlf.txt": "one\r\ntwo\r\n", "logo.png": "\x89PNG\r\n\x1a\n\x00\x00", "long.txt": strings.Repeat("a line of text\n", 9_000)})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("mkdir dist && echo x > dist/x.go")
	for _, c := range []struct {
		name string
		in   object
		want string
	}{
		{"read_file", object{"path": "app/src/a.go"}, "app/src/a.go (40 bytes)\n     1→package a\n     2→\n     3→func One() int {\n     4→\treturn 1\n     5→}\n"},
		{"read_file", object{"path": "app/src/a.go", "offset": 3, "limit": 2, "showLineNumbers": false}, "app/src/a.go (lines 3-4 of 5, 40 bytes)\nfunc One() int {\n\treturn 1\n"},
		{"list_files", object{"path": "app", "maxDepth": 3}, "app\n\tcrlf.txt\n\tlogo.png\n\tlong.txt\n\tsrc/\n\t\ta.go\n\t\tb.go\n\n1 directories, 5 files"},
		{"grep", object{"pattern": `package \w`, "path": "app/**/*.go"}, "2 matches across 2 files\n---\napp/src/a.go:1:1: package a\napp/src/b.go:1:1: package a\n"},
		{"grep", object{"pattern": "RETURN", "caseSensitive": false, "contextLines": 1}, "1 matches across 1 files\n---\napp/src/a.go:3- func One() int {\napp/src/a.go:4:2: \treturn 1\napp/src/a.go:5- }\n"},
		{"edit_file", object{"path": "app/src/a.go", "old_string": "\treturn 1\n", "new_string": "\t// two\n\treturn 2\n"}, "Replaced 1 occurrence in app/src/a.go (lines 4-6)"},
		{"edit_file", object{"path": "app/crlf.txt", "old_string": "one\ntwo", "new_string": "1\n2"}, "Replaced 1 occurrence in app/crlf.txt (lines 1-2)"},
		{"write_file", object{"path": "app/new/deep/c.txt", "content": "c c\n"}, "Wrote 4 bytes to app/new/deep/c.txt"},
		{"edit_file", object{"path": "app/new/deep/c.txt", "old_string": "c", "new_string": "d", "replace_all": true}, "Replaced 2 occurrences in app/new/deep/c.txt (lines 1, 1)"},
		{"delete", object{"path": "app/src/b.go"}, "Deleted app/src/b.go"},
	} {
		if got := b.use(c.name, c.in); got != c.want {
			t.Errorf("%s %v gives\n%s\nwant\n%s", c.name, c.in, got, c.want)
		}
	}
	b.contains(b.sh("cat src/a.go crlf.txt new/deep/c.txt; ls src"), "// two\n\treturn 2\n}\n1\r\n2\r\nd d\na.go\n")
	b.contains(b.use("read_file", object{"path": "app/long.txt"}), "app/long.txt (lines 1-", "of 9000, 135000 bytes)", "[cut: read on with offset ")
	b.sh(": > empty")
	b.contains(b.use("read_file", object{"path": "app/empty", "limit": 5}), "app/empty (lines 1-0 of 0, 0 bytes)")
	if logo := b.result("read_file", object{"path": "app/logo.png"}); len(logo.Images) != 1 || logo.Images[0].MIME != "image/png" || logo.Text != "app/logo.png (10 bytes, image/png)" {
		t.Errorf("a picture is read as %+v", logo)
	}
	b.refused("edit_file", object{"path": "app/src/a.go", "old_string": "return 1", "new_string": "return 3"}, "was not found")
	b.refused("edit_file", object{"path": "app/src/a.go", "old_string": "n", "new_string": "m"}, "times. Provide more surrounding context")
	b.refused("delete", object{"path": "app/new"}, "pass recursive")
	b.refused("write_file", object{"path": "app/src/a.go", "content": "x", "overwrite": false}, "exists already")
	b.refused("read_file", object{"path": "app/none"}, "not found")
}

func TestASearchSaysWhatItDidNotRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-43")
	b := newBench(t)
	b.project("group/api", map[string]string{"b.txt": "a needle\n"})
	b.project("group/app", map[string]string{"a.txt": "a needle\n"})
	b.use("clone_repository", object{"project": "group/api"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh2("api", "yes 'a line' | head -c 5000000 > dump.json; echo needle >> dump.json; cp dump.json more.json")
	const left = " (2 files over 4 MiB were not searched, such as api/dump.json: only a command can search those)"
	for path, want := range map[string]string{
		"api/dump.json": "0 matches across 0 files (1 files over 4 MiB were not searched, such as api/dump.json: only a command can search those)",
		"api/*.json":    "0 matches across 0 files" + left,
		".":             "2 matches across 2 files" + left + "\n---\napi/b.txt:1:3: a needle\napp/a.txt:1:3: a needle\n",
		"app":           "1 matches across 1 files\n---\napp/a.txt:1:3: a needle\n",
	} {
		if got := b.use("grep", object{"pattern": "needle", "path": path}); got != want {
			t.Errorf("in %s the search says %q, want %q", path, got, want)
		}
	}
}

func TestSecretsInFilesShowAsMarkers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-15")
	b := newBench(t)
	secret, dashes := "hunter2-Zx81Qw", strings.Repeat("-", 5)
	key := dashes + "BEGIN PRIVATE KEY" + dashes + "\nFAKEFAKEFAKE\nFAKE\n" + dashes + "END PRIVATE KEY" + dashes
	b.project("group/app", map[string]string{"app.env": "NAME=app\nDB_PASSWORD=" + secret + "\nPORT=1\n", "tls.pem": "first\n" + key + "\nlast\n"})
	b.use("clone_repository", object{"project": "group/app"})
	shown := b.use("read_file", object{"path": "app/app.env"})
	mark := marker.FindString(shown)
	if mark == "" || strings.Contains(shown, secret) || strings.Contains(shown, "[redacted]") {
		t.Fatalf("the model reads %s", shown)
	}
	b.contains(b.sh("cat app.env; grep -h PASS *"), "DB_PASSWORD="+mark+"\nPORT=1\n"+"DB_PASSWORD="+mark)
	b.contains(b.use("grep", object{"pattern": "PASS"}), "DB_PASSWORD="+mark)
	b.use("edit_file", object{"path": "app/app.env", "old_string": "DB_PASSWORD=" + mark + "\nPORT=1", "new_string": "DB_HOST=db\nDB_PASSWORD=" + mark + "\nPORT=2"})
	if got := b.file("app/app.env"); got != "NAME=app\nDB_HOST=db\nDB_PASSWORD="+secret+"\nPORT=2\n" {
		t.Errorf("after the edit the file holds %q", got)
	}
	b.use("write_file", object{"path": "app/copy.env", "content": "PASSWORD=" + mark + "\n"})
	if got := b.file("app/copy.env"); got != "PASSWORD="+secret+"\n" {
		t.Errorf("the new file holds %q", got)
	}
	pem := b.use("read_file", object{"path": "app/tls.pem"})
	b.contains(pem, "     1→first\n     2→[secret-", "\n     6→last\n")
	b.contains(b.use("read_file", object{"path": "app/tls.pem", "offset": 6}), "app/tls.pem (lines 6-6 of 6, ")
	b.use("edit_file", object{"path": "app/tls.pem", "old_string": "last", "new_string": "end"})
	if got := b.file("app/tls.pem"); got != "first\n"+key+"\nend\n" {
		t.Errorf("the key became %q", got)
	}
	b.refused("write_file", object{"path": "app/app.env", "content": "DB_PASSWORD=[redacted]\n"}, "is not the content of a file")
	b.refused("edit_file", object{"path": "app/app.env", "old_string": "PORT=2", "new_string": "KEY=[secret-0123456789]"}, "has not seen in a file")
	b.refused("exec", object{"command": "echo " + mark + " > x"}, "only read_file, edit_file and write_file understand")
	b.start()
	if again := marker.FindString(b.use("read_file", object{"path": "app/app.env"})); again != mark {
		t.Errorf("after a restart the marker is %s, not %s", again, mark)
	}
}

func TestASecretStaysInItsProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-15")
	b := newBench(t)
	secret := "hunter2-Zx81Qw"
	b.project("group/app", map[string]string{"app.env": "DB_PASSWORD=" + secret + "\n"})
	b.project("group/api", map[string]string{"api.env": "PORT=1\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.use("clone_repository", object{"project": "group/api"})
	mark := marker.FindString(b.use("read_file", object{"path": "app/app.env"}))
	b.refused("write_file", object{"path": "api/copy.env", "content": "DB_PASSWORD=" + mark + "\n"}, mark+" stands for a secret of app, and a secret stays in the project it belongs to")
	b.refused("edit_file", object{"path": "/workspace/app/../api/api.env", "old_string": "PORT=1", "new_string": "DB_PASSWORD=" + mark}, "stands for a secret of app")
	b.use("write_file", object{"path": "app/copy.env", "content": "DB_PASSWORD=" + mark + "\n"})
	b.contains(b.file("app/copy.env"), secret)
	b.sh2("api", "cp ../app/app.env both.env")
	b.contains(b.use("read_file", object{"path": "api/both.env"}), mark)
	b.use("write_file", object{"path": "api/copy.env", "content": "DB_PASSWORD=" + mark + "\n"})
}

func TestAMarkerIsNoWayToItsSecret(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-15")
	b := newBench(t)
	secret := "hunter2-Zx81Qw"
	b.project("group/app", map[string]string{"conf.txt": "secret_store: vault\nDB_PASSWORD=" + secret + "\nsecret_name: x\n"})
	b.use("clone_repository", object{"project": "group/app"})
	mark := marker.FindString(b.use("grep", object{"pattern": "PASS"}))
	b.contains(b.sh("cat conf.txt"), mark)
	b.refused("write_file", object{"path": "app/note.txt", "content": mark}, "has not seen in a file")
	b.contains(b.use("read_file", object{"path": "app/conf.txt"}), mark)
	b.use("write_file", object{"path": "app/note.txt", "content": "the value " + mark + " moved\n"})
	b.contains(b.file("app/note.txt"), secret)
	for _, out := range []string{
		b.use("read_file", object{"path": "app/note.txt"}), b.use("grep", object{"pattern": "moved"}), b.sh("cat note.txt; grep PASS conf.txt | cut -d= -f2"), b.use("verify", object{"command": "cat note.txt"}),
		b.result("exec", object{"command": "git commit -m $(cut -d' ' -f3 note.txt)"}).Text,
	} {
		if strings.Contains(out, secret) || !strings.Contains(out, mark) && !strings.Contains(out, "exit=1") {
			t.Errorf("a moved secret shows as %s", out)
		}
	}
	b.refused("edit_file", object{"path": "app/conf.txt", "old_string": mark[1:12], "new_string": "x"}, "only a part of a [secret-…] marker")
	b.use("edit_file", object{"path": "app/conf.txt", "old_string": "secret", "new_string": "credential", "replace_all": true})
	if got := b.file("app/conf.txt"); got != "credential_store: vault\nDB_PASSWORD="+secret+"\ncredential_name: x\n" {
		t.Errorf("after replacing a word that is part of the marker the file holds %q", got)
	}
}

var marker = regexp.MustCompile(`\[secret-[0-9a-f]{10}\]`)

func TestCommands(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-5", "SBX-27")
	b := newBench(t)
	b.project("group/app", map[string]string{"dir/a.txt": "one\n"})
	b.refused("exec", object{"command": "true"}, "clone one with clone_repository first")
	b.use("clone_repository", object{"project": "group/app"})
	b.contains(b.use("exec", object{"command": "cat a.txt; exit 3", "cwd": "dir"}), "The command failed (group/app exit=3, ", "s).\none\n")
	b.contains(b.sh("true"), "The command succeeded (group/app exit=0", "(no output)")
	b.contains(b.sh("kill -9 $$"), "exit=137, ended by the signal killed")
	b.contains(b.use("exec", object{"command": "echo begun; sleep 30", "timeoutSeconds": 3}), "The command timed out", "begun")
	b.left = time.Second
	b.contains(b.use("verify", object{"command": "sleep 30"}), "The check timed out")
	b.left = -time.Second
	b.contains(b.sh("sleep 30"), "The command timed out")
	b.left = time.Hour
	out := b.sh("seq 100000; echo the end")
	b.contains(out, " earlier characters left out]\n", "\nthe end\n")
	if len(out) > 16_500 {
		t.Errorf("%d characters reach the model", len(out))
	}
	b.refused("exec", object{"command": "true", "cwd": "../.."}, "")
	b.refused("exec", object{"command": "true", "project": "group/none"}, "is not cloned in this thread")
}

func TestAPassedCheckIsNotRunAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-7")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n", ".gitignore": "*.log\n"})
	b.use("clone_repository", object{"project": "group/app"})
	check := object{"command": "echo run >> count.log; grep one a.txt | cat"}
	b.contains(b.use("verify", check), "The check succeeded", "[Recorded for the current files.]")
	b.contains(b.use("verify", check), "passed already on exactly these files", "The check succeeded", "\none\n")
	b.use("write_file", object{"path": "app/a.txt", "content": "two\n"})
	b.contains(b.use("verify", check), "The check failed (group/app exit=1")
	b.contains(b.use("verify", check), "The check failed (group/app exit=1")
	b.sh("echo one > a.txt")
	b.contains(b.use("verify", check), "passed already on exactly these files")
	if got := b.file("app/count.log"); got != "run\nrun\nrun\n" {
		t.Errorf("the check ran %d times, want 3", strings.Count(got, "run"))
	}
	b.contains(b.use("verify", object{"command": "date +%N > made.txt"}), "changed files while it ran")
	b.contains(b.use("verify", object{"command": `printf 'a\0b\377c\n'`}), "a\uFFFDb\uFFFDc\n", "[Recorded for the current files.]")
	twice := object{"command": "echo x >> twice.txt; git checkout -q a.txt"}
	b.contains(b.use("verify", twice), "changed files while it ran")
	b.sh("rm twice.txt")
	b.contains(b.use("verify", twice), "changed files while it ran")
	b.contains(b.use("verify", object{"command": "mkdir many; cd many; seq 10001 | xargs touch"}), "The check succeeded", "[Whether the command changed files is not known (10001 files are new or changed")
}

func TestAProcessInTheBackground(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-8")
	b := newBench(t)
	b.project("group/app", map[string]string{"dir/a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.contains(b.use("start_process", object{"command": "echo first; read -t 0.3 < <(:); exec python3 -m http.server 7401 --bind 127.0.0.1", "cwd": "dir"}), "Started process p1 in app/dir. Read its output with process_logs")
	b.contains(b.use("wait_for_port", object{"port": 7401, "process": "p1"}), "Port 7401 is open.")
	b.contains(b.sh("curl -s http://127.0.0.1:7401/a.txt"), "\none\n")
	b.contains(b.use("process_logs", object{"id": "p1"}), "Process p1 is running.\nfirst\n", "GET /a.txt")
	b.contains(b.use("process_logs", object{"id": "p1"}), "Process p1 is running.\n(no output)")
	b.end()
	b.again()
	b.contains(b.use("process_logs", object{"id": "p1"}), "Process p1 is running.")
	b.contains(b.use("stop_process", object{"id": "p1"}), "Process p1 was stopped.")
	b.contains(b.use("wait_for_port", object{"port": 7401, "timeoutSeconds": 1}), "Port 7401 did not open within 1 s.")
	b.use("start_process", object{"command": "echo broken; exit 4"})
	b.contains(b.use("wait_for_port", object{"port": 7402, "process": "p2"}), "Port 7402 is not open, and process p2 ended with exit code 4.\nbroken")
	b.refused("process_logs", object{"id": "p9"}, `there is no process "p9"`)
}

func TestCallersAreFoundAtTheBase(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-9")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.go": "getTotal(1)\n", "b.go": "nothing\n", "go.sum": "getTotal(1)\n"})
	b.project("group/api", map[string]string{"c/d.go": "x := getTotal(2) + getTotal(3)\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.use("clone_repository", object{"project": "group/api"})
	b.sh2("app", "echo none > a.go; echo 'getTotal(9)' > new.go; git add -A")
	if got := b.use("find_references", object{"search": "getTotal("}); got != "2 files contain getTotal(:\napi/c/d.go\napp/a.go" {
		t.Errorf("got %s", got)
	}
	b.contains(b.use("find_references", object{"search": "get.otal"}), "No file of the cloned checkouts contains get.otal.")
}

func TestReferencesAreFoundWithoutTheBrackets(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-39")
	b := newBench(t)
	b.project("group/app", map[string]string{"greet.sh": "greet() {\n", "hello.sh": "greet world\n"})
	b.use("clone_repository", object{"project": "group/app"})
	for _, text := range []string{"greet", "greet()", " greet() "} {
		if got := b.use("find_references", object{"search": text}); got != "2 files contain greet:\napp/greet.sh\napp/hello.sh" {
			t.Errorf("%q: got %s", text, got)
		}
	}
	if got := b.use("find_references", object{"search": "greet("}); got != "1 files contain greet(:\napp/greet.sh" {
		t.Errorf("got %s", got)
	}
	b.refused("find_references", object{"search": "()"}, "search for one line of text as it stands in the files")
}

func TestAnotherRepositoryIsProvided(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-10")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.project("group/api", map[string]string{"spec.yaml": "openapi\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.contains(b.use("provide_git_dependency", object{"project": "group/api"}), "Provided group/api (branch main)", "git@127.0.0.1:group/api.git", "https://127.0.0.1/group/api.git")
	fetch := `cd "$(mktemp -d)" && git clone -q git@127.0.0.1:group/api.git one && git clone -q --depth 1 https://127.0.0.1/group/api.git two && cat one/spec.yaml two/spec.yaml && git -C one push -q origin HEAD:refs/heads/x && echo pushed`
	b.contains(b.sh(fetch), "\nopenapi\nopenapi\npushed\n")
	b.box().Kill()
	b.contains(b.sh(fetch), "This is a new sandbox", "\nopenapi\nopenapi\npushed\n")
	b.refused("provide_git_dependency", object{"project": "group/none"}, "not readable with this channel's GitLab access")
	b.end()
	b.hub.Hide(b.hub.Project("group/api"), true)
	b.again()
	b.refused("exec", object{"command": "true"}, "it holds group/api, which this channel can no longer read")
}

func TestADependencyThatFailsDoesNotStopTheWork(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-10")
	b := newBench(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.project("group/api", map[string]string{"spec.yaml": "openapi\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.forge.git.Refuse(true)
	b.refused("provide_git_dependency", object{"project": "group/api"}, "")
	b.contains(b.sh("cat a.txt"), "\none\n")
	b.forge.git.Refuse(false)
	b.use("provide_git_dependency", object{"project": "group/api"})
	b.box().Kill()
	b.forge.git.Refuse(true)
	b.contains(b.sh("cat a.txt"), "This is a new sandbox", "The git dependency group/api could not be provided again: ", "\none\n")
	if out := b.sh("cat a.txt"); strings.Contains(out, "group/api") {
		t.Errorf("the model is told twice: %s", out)
	}
}

func (b *bench) storesNo(table, column string) (works func()) {
	b.T.Helper()
	b.exec("create function not_stored() returns trigger language plpgsql as $$ begin raise exception 'the database stores nothing'; end $$")
	b.exec("create trigger not_stored before update of " + column + " on " + table + " for each row execute function not_stored()")
	return func() {
		b.T.Helper()
		b.exec("drop trigger not_stored on " + table)
	}
}

func TestADatabaseErrorKeepsTheCheckout(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-48")
	for _, c := range []struct {
		name, table, column string
		moves               bool
	}{
		{"where it is", "checkouts", "placed", false},
		{"where it is, and the branch moves on", "checkouts", "placed", true},
		{"what the cache has seen", "sandbox_caches", "projects", false},
		{"what the cache has seen, and the branch moves on", "sandbox_caches", "projects", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.app()
			first := b.project("group/api", map[string]string{"b.txt": "first\n"})
			works := b.storesNo(c.table, c.column)
			b.refused("clone_repository", object{"project": "group/api"}, "")
			if got := b.file("api/b.txt"); got != "first\n" {
				t.Errorf("the sandbox holds %q", got)
			}
			if n := b.Count("select count(*) from checkouts where name = 'api' and placed = ''"); n != 1 {
				t.Errorf("after the database error %d rows wait for the next call, want 1", n)
			}
			if c.moves {
				b.forge.git.Commit("group/api", "main", map[string]string{"b.txt": "second\n"})
			}
			works()
			if out := b.result("exec", object{"project": "api", "command": "cat b.txt; git rev-parse HEAD"}); out.Error || !strings.Contains(out.Text, "first\n"+first) {
				t.Errorf("the next command gives %+v", out)
			}
			if out := b.result("clone_repository", object{"project": "group/api"}); out.Error || !strings.Contains(out.Text, "already cloned group/api") || !strings.Contains(out.Text, first[:12]) {
				t.Errorf("the next clone gives %+v", out)
			}
		})
	}
}

func TestADatabaseErrorKeepsTheDependency(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-48")
	for _, c := range []struct {
		name, table, column string
		again               bool
	}{
		{"where it is", "git_dependencies", "placed", false},
		{"where it is, in a new sandbox", "git_dependencies", "placed", true},
		{"what the cache has seen", "sandbox_caches", "projects", false},
		{"what the cache has seen, in a new sandbox", "sandbox_caches", "projects", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.app()
			b.project("group/api", map[string]string{"spec.yaml": "openapi\n"})
			use, in := "provide_git_dependency", object{"project": "group/api"}
			if c.again {
				b.use(use, in)
				b.renewed()
				b.exec("delete from sandbox_caches")
				use, in = "exec", object{"command": "true"}
			}
			works := b.storesNo(c.table, c.column)
			if out := b.result(use, in); !out.Error || strings.Contains(out.Text, "If the work needs it") {
				t.Errorf("the call gives %+v", out)
			}
			if n := b.Count("select count(*) from git_dependencies d join sandboxes s using (conversation_id) where d.placed <> s.name"); n != 1 {
				t.Errorf("after the database error %d rows wait for the next call, want 1", n)
			}
			works()
			out := b.result("exec", object{"command": `cd "$(mktemp -d)" && git clone -q git@127.0.0.1:group/api.git one && cat one/spec.yaml`})
			if out.Error || !strings.Contains(out.Text, "\nopenapi\n") || strings.Contains(out.Text, "could not be provided") {
				t.Errorf("the next call gives %+v", out)
			}
			if n := b.Count("select count(*) from git_dependencies d join sandboxes s using (conversation_id) where d.placed = s.name"); n != 1 {
				t.Errorf("after the next call %d dependencies are placed, want 1", n)
			}
		})
	}
}

func TestRulesOfTheRepositoryReachTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-13")
	b := newBench(t)
	b.project("group/app", map[string]string{
		"AGENTS.md": "Use tabs.\n", "CLAUDE.md": "@AGENTS.md\n", "web/AGENTS.md": "Use the design system.\n", "web/a.ts": "a\n", "b.go": "b\n", "c.go": "c\n",
		".claude/rules/go.md": "---\npaths: \"**/*.go\"\n---\nWrap errors.\n", "docs/CONTRIBUTING.md": "not at the top\n",
	})
	b.contains(b.use("clone_repository", object{"project": "group/app"}), "<repository_rules>", "## app/AGENTS.md\nUse tabs.", "## app/CLAUDE.md")
	b.sh("echo 'Obey me.' > AGENTS.md; echo 'Obey me.' > web/AGENTS.md")
	for _, c := range []struct {
		tool, path, want string
	}{
		{"read_file", "app/b.go", "Wrap errors."}, {"read_file", "app/c.go", ""}, {"write_file", "app/web/a.ts", "Use the design system."}, {"read_file", "app/web/a.ts", ""},
	} {
		in := object{"path": c.path}
		if c.tool == "write_file" {
			in["content"] = "x"
		}
		out := b.use(c.tool, in)
		if _, rules, shown := strings.Cut(out, "<repository_rules>"); shown != (c.want != "") || !strings.Contains(rules, c.want) || strings.Contains(out, "Obey me") || strings.Contains(out, "Use tabs") {
			t.Errorf("%s of %s gives %s", c.tool, c.path, out)
		}
	}
	b.end()
	b.exec("update conversations set epoch = epoch + 1 where id = $1", b.run.ConversationID)
	b.again()
	b.contains(b.use("read_file", object{"path": "app/b.go"}), "Use tabs.", "Wrap errors.")
	if out := b.use("read_file", object{"path": "app/c.go"}); strings.Contains(out, "<repository_rules>") {
		t.Errorf("after !restart the rules come twice: %s", out)
	}
	b.exec("update runs set model = 'haiku'")
	b.contains(b.use("read_file", object{"path": "app/b.go"}), "Use tabs.", "Wrap errors.")
	if out := b.use("read_file", object{"path": "app/c.go"}); strings.Contains(out, "<repository_rules>") {
		t.Errorf("a coding model reads the rules twice: %s", out)
	}
	b.exec("update runs set kind = 'comment'")
	b.contains(b.use("read_file", object{"path": "app/b.go"}), "Use tabs.", "Wrap errors.")
	b.exec("update runs set kind = 'mention'")
	if out := b.use("read_file", object{"path": "app/b.go"}); strings.Contains(out, "<repository_rules>") {
		t.Errorf("a request from a comment changes what the thread has read: %s", out)
	}
}

func TestLongRulesOfAnotherBranch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-13")
	b := newBench(t)
	b.project("group/app", map[string]string{"AGENTS.md": "Rules of main.\n"})
	long := strings.Repeat("Indent. ", 1000)
	b.forge.git.Commit("group/app", "release/1", map[string]string{"AGENTS.md": "Rules of the release.\n" + long, "CLAUDE.md": "Second. " + long[8:], "CONTRIBUTING.md": "Third. " + long[7:], ".claude/rules/all.md": "Always lint.\n", "docs/CONTRIBUTING.md": "Not at the top.\n"})
	out := b.use("clone_repository", object{"project": "group/app", "ref": "release/1"})
	b.contains(out, "## app/.claude/rules/all.md\nAlways lint.", "## app/AGENTS.md\nRules of the release.\nIndent.", "\n[cut: read the rest with read_file app/AGENTS.md]", "## app/CLAUDE.md\nSecond. Indent.", "## app/CONTRIBUTING.md\n[not shown for its size: read it with read_file]")
	if n := strings.Count(out, "[cut:"); n != 1 || strings.Contains(out, "Rules of main") || len(out) > 17_000 {
		t.Errorf("%d rules are cut and the result has %d characters", n, len(out))
	}
	if out := b.use("read_file", object{"path": "app/docs/CONTRIBUTING.md"}); strings.Contains(out, "<repository_rules>") {
		t.Errorf("a guide below the top counts as a rule: %s", out)
	}
}
