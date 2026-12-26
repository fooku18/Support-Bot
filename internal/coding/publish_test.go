//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

type shop struct {
	*bench
	app *fakegitlab.Project
}

func newShop(t *testing.T) *shop {
	t.Helper()
	s := &shop{bench: newBench(t)}
	s.join()
	s.project("group/app", map[string]string{"a.txt": "one\n", "b.txt": "two\n"})
	s.app = s.hub.Project("group/app")
	s.use("clone_repository", object{"project": "group/app"})
	return s
}

func (s *shop) write(file, content string) {
	s.T.Helper()
	s.use("write_file", object{"path": "app/" + file, "content": content})
}

func change(edit object) object {
	in := object{"title": "Round prices", "description": "Prices show two decimals."}
	for name, value := range edit {
		in[name] = value
	}
	return in
}

func (s *shop) publish(edit object) string {
	s.T.Helper()
	return s.use("publish", change(edit))
}

func (s *shop) stopped(edit object, words string) {
	s.T.Helper()
	before := s.git("git for-each-ref")
	s.refused("publish", change(edit), words)
	if after := s.git("git for-each-ref"); after != before {
		s.T.Errorf("%s: something was pushed: %s", words, after)
	}
}

func (s *shop) git(command string) string {
	s.T.Helper()
	return s.forge.git.In(s.app.Data["path_with_namespace"].(string), command)
}

func (s *shop) request() fakegitlab.Object {
	s.T.Helper()
	all := s.hub.Requests(s.app)
	if len(all) != 1 {
		s.T.Fatalf("%d merge requests, want one", len(all))
	}
	return all[0]
}

func (s *shop) described() string {
	s.T.Helper()
	return s.request()["description"].(string)
}

func (s *shop) branch() string {
	return "support-agent/" + strings.ReplaceAll(s.run.ConversationID, "-", "")[:16]
}

func (s *shop) commits() []string {
	s.T.Helper()
	return strings.Fields(s.git("git log --format=%H main.." + s.branch()))
}

func (s *shop) planned(p string) {
	s.T.Helper()
	s.exec("update plans set plan = $1", p)
}

func (s *shop) writes() (out []string) {
	for _, c := range s.hub.Calls() {
		if c.Method != "GET" {
			out = append(out, c.Method+" "+c.Path[strings.LastIndex(c.Path, "/projects/"):])
		}
	}
	return out
}

func TestAChangeBecomesAMergeRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-1", "PUB-2", "PUB-4", "PUB-9", "PUB-13")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.sh("printf new > c.sh && chmod +x c.sh && git config user.name x && git config user.email x@example.com && git commit -qam 'made inside' && printf ignored > .git/x")
	s.contains(s.publish(object{"title": "[Draft] Draft: Round prices\nand more"}), "Published group/app: commit ", " on "+s.branch()+" and merge request !1 (https://gitlab.example.com/group/app/-/merge_requests/1) into main.")
	m := s.request()
	if m["title"] != "Draft: Round prices" || m["target_branch"] != "main" || m["source_branch"] != s.branch() || m["draft"] != true || m["force_remove_source_branch"] != false {
		t.Errorf("the merge request is %v", m)
	}
	id := strings.ReplaceAll(s.run.ConversationID, "-", "")
	tree := s.git("git rev-parse " + s.branch() + "^{tree}")
	if got, want := s.git("git log --format='%an <%ae>|%cn <%ce>|%P|%B' main.."+s.branch()),
		"Lumi <lumi@example.com>|Lumi <lumi@example.com>|"+s.git("git rev-parse main")+"|Round prices\n\n[task:"+id+"] run-1 tree:"+tree; got != want {
		t.Errorf("the branch has\n%s\nwant\n%s", got, want)
	}
	if got := s.git("git diff --raw --abbrev=1 main " + s.branch() + " | cut -d' ' -f1,2,5-; git show " + s.branch() + ":a.txt"); got != ":100644 100644 M\ta.txt\n:000000 100755 A\tc.sh\nchanged" {
		t.Errorf("the commit holds %s", got)
	}
	s.contains(s.described(), "Prices show two decimals.", fmt.Sprintf("Task: %s | Run: 1 | Commit: %s | Tree: %s\n\n[task:%s]\n<!-- support-agent:end -->", id, s.commits()[0], tree, id))
	s.publish(nil)
	if n := len(s.commits()); n != 1 || s.forge.git.Pushes != 1 {
		t.Errorf("without a change there are %d commits and %d pushes", n, s.forge.git.Pushes)
	}
	s.over()
	s.again()
	s.project("group/api", map[string]string{"x": "x"})
	s.exec("update planned_projects set checkout = 'api' where project_id = $1", s.forge.ids["group/api"])
	s.write("a.txt", "changed again\n")
	s.exec("update publications set draft = ''")
	long := "Round to cents" + strings.Repeat(" and more", 25)
	s.contains(s.publish(object{"title": long}), "merge request !1 ", "It is a draft, because a person made it one.", "The confirmed plan also changes files in api, with no merge request in this thread yet")
	if got := s.commits(); len(got) != 2 || s.request()["title"] != "Draft: "+long || !strings.Contains(s.described(), "Run: 2 | Commit: "+got[0]) {
		t.Errorf("after the second change there are the commits %v and %v", got, s.request())
	}
}

func TestOnlyWhatThePlanPublishes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-3")
	s := newShop(t)
	s.stopped(nil, "the files of group/app are as they were cloned")
	s.write("a.txt", "changed\n")
	s.planned(`{"deliverable":"sandbox_only"}`)
	s.stopped(nil, "the confirmed plan keeps this change in the sandbox")
	s.planned(`{}`)
	s.exec("update planned_projects set published = false")
	s.stopped(nil, "the confirmed plan changes nothing in group/app")
	if _, err := s.DB.Exec(t.Context(), `insert into publications (conversation_id, project_id, project, plan_id, target, run_id, branch, base)
		select conversation_id, $1, 'group/app', id, 'main', run_id, 'x', 'x' from plans`, s.forge.ids["group/app"]); err == nil {
		t.Error("the database takes a publication that no plan allows")
	}
	s.exec("update planned_projects set published = true")
	s.git("git branch develop main")
	s.sh("git checkout -q -b develop")
	s.publish(nil)
	if m := s.request(); m["target_branch"] != "main" {
		t.Errorf("the merge request goes into %v", m["target_branch"])
	}
}

func TestEachWriteAsksAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-5")
	for name, take := range map[string]func(s *shop){
		"the person left the channel": func(s *shop) {
			s.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
			s.Clock.Advance(2 * 60 * 1e9)
		},
		"the channel is off": func(s *shop) {
			s.Must(s.Settings.TurnOff(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel))
		},
		"the connection is gone":    func(s *shop) { s.connect("") },
		"the project is not shared": func(s *shop) { s.hub.Hide(s.app) },
	} {
		for moment, at := range map[string]func(s *shop, do func()){
			"before the push": func(s *shop, do func()) {
				s.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
					if done && strings.HasSuffix(c.Path, "/merge_requests") {
						do()
					}
					return false
				})
			},
			"after the push": func(s *shop, do func()) {
				s.forge.git.SetLost(func(done bool) bool {
					if done {
						do()
					}
					return false
				})
			},
		} {
			t.Run(name+" "+moment, func(t *testing.T) {
				s := newShop(t)
				s.write("a.txt", "changed\n")
				at(s, sync.OnceFunc(func() { take(s) }))
				out, err := s.try(t.Context(), s.key(), "publish", change(nil))
				if err == nil && !out.Error {
					t.Fatalf("it was published: %s", out.Text)
				}
				pushed := strings.HasPrefix(moment, "after")
				if got := s.git("git for-each-ref 'refs/heads/support-agent/*'"); (got != "") != pushed {
					t.Errorf("the branches are %q", got)
				}
				if got := s.writes(); len(got) > 0 {
					t.Errorf("GitLab got %v", got)
				}
				if pushed && !strings.Contains(out.Text, "is on the branch "+s.branch()+" of group/app at GitLab, but the work on its merge request did not finish") {
					t.Errorf("the model reads %q", out.Text)
				}
			})
		}
	}
}

func TestNoSecretIsPublished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-6")
	s := newShop(t)
	secret := "glpat-" + strings.Repeat("a1B2c3", 4)
	s.write("a.txt", "changed\n")
	s.result("verify", object{"command": "false # --token " + secret})
	s.hook("echo 'GitLab: no " + secret + "'; exit 1")
	in := object{"title": "Round " + secret, "description": "Uses " + secret, "planDeviations": []object{{"file": "app/a.txt", "reason": "for " + secret}},
		"failures": []object{{"command": "false # --token " + secret, "reason": "needs " + secret}}}
	out := s.result("publish", change(in))
	s.hook("exit 0")
	out.Text += s.publish(in)
	raw, err := json.Marshal(s.hub.Requests(s.app))
	s.Must(err)
	for where, text := range map[string]string{"GitLab": string(raw), "the commit": s.git("git log " + s.branch()), "the log": s.Logged(), "the result": out.Text} {
		if strings.Contains(text, secret) || strings.Contains(text, "synthetic-git-password") {
			t.Errorf("%s holds a secret: %s", where, text)
		}
	}
	s.contains(string(raw), "Uses [redacted]", "for [redacted]", "needs [redacted]")
}

func TestAKnownSecretIsHiddenInEveryForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-6")
	s := newShop(t)
	secret := "hunter2-Zx81Qw"
	s.project("group/api", map[string]string{"app.env": "DB_PASSWORD=" + secret + "\n"})
	s.use("clone_repository", object{"project": "group/api"})
	mark := marker.FindString(s.use("read_file", object{"path": "api/app.env"}))
	s.use("write_file", object{"path": "app/a.txt", "content": "changed\n"})
	s.result("verify", object{"command": "false " + secret, "project": "group/app"})
	s.use("publish", change(object{"project": "group/app", "title": "Round " + mark + " " + secret, "description": "Uses " + mark + " and " + secret,
		"planDeviations": []object{{"file": "app/a.txt", "reason": "for " + secret}}, "failures": []object{{"command": "false " + secret, "reason": "needs " + mark}}}))
	raw, err := json.Marshal(s.hub.Requests(s.app))
	s.Must(err)
	for where, text := range map[string]string{"GitLab": string(raw), "the commit": s.git("git log " + s.branch())} {
		if strings.Contains(text, secret) || strings.Contains(text, mark) {
			t.Errorf("%s holds a secret or its marker: %s", where, text)
		}
	}
	s.contains(string(raw), "Round [redacted] [redacted]", "Uses [redacted] and [redacted]", "for [redacted]", "needs [redacted]", "false [redacted]")
}

func TestANewSecretHoldsThePublicationBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-30")
	s := newShop(t)
	known, made, foreign := "hunter2-Zx81Qw", "glpat-"+strings.Repeat("a1B2c3", 4), "hunter3-Yw92Rv"
	s.project("group/api", map[string]string{"app.env": "DB_PASSWORD=" + foreign + "\n"})
	s.project("group/web", map[string]string{"app.env": "NAME=web\nDB_PASSWORD=" + known + "\n"})
	s.use("clone_repository", object{"project": "group/api"})
	s.use("clone_repository", object{"project": "group/web"})
	s.app = s.hub.Project("group/web")
	of := func(edit object) object {
		in := object{"project": "group/web"}
		for name, value := range edit {
			in[name] = value
		}
		return in
	}
	s.sh2("web", "mkdir conf; cp app.env conf/test.env; echo TOKEN="+made+" >> conf/test.env; echo x > plain.txt")
	s.stopped(of(nil), "values that look like secrets are new to the project:\n- conf/test.env\n")
	s.stopped(of(object{"secrets": []object{{"file": "web/plain.txt", "reason": "made up"}}}), "- conf/test.env\n")
	s.sh2("web", "cp ../api/app.env conf/other.env")
	s.stopped(of(object{"secrets": []object{{"file": "web/conf/test.env", "reason": "made up"}, {"file": "web/conf/other.env", "reason": "made up"}}}), "conf/other.env holds a secret of another project (api/app.env holds it too)")
	s.sh2("web", "rm conf/other.env")
	s.use("publish", change(of(object{"secrets": []object{{"file": "web/conf/test.env", "reason": "Made up <!-- for\nthe test."}}})))
	s.contains(s.described(), "## Values that look like secrets\n\n- `conf/test.env`: Made up < !-- for the test.\n\n## Independent review\n\n")
	s.sh2("web", "sed -i /TOKEN/d conf/test.env")
	s.use("publish", change(of(nil)))
	if strings.Contains(s.described(), "look like secrets") {
		t.Errorf("a value that is in the project already is named: %s", s.described())
	}
}

func (s *shop) hook(script string) {
	s.T.Helper()
	s.git("printf '#!/bin/sh\\n%s\\n' \"" + script + "\" > hooks/pre-receive; chmod +x hooks/pre-receive")
}

func TestTheTextOfAPersonStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-7", "PUB-8")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(object{"description": "First.\n<!-- support-agent:end -->\nstill mine\n/merge\n/usr/bin/env stays\n<!-- support-agent:start -->"})
	text := s.described()
	if strings.Count(text, "<!-- support-agent:start -->") != 1 || strings.Count(text, "<!-- support-agent:end -->") != 1 || !strings.HasSuffix(text, "<!-- support-agent:end -->") {
		t.Errorf("the model ended its section: %s", text)
	}
	s.contains(text, "\\/merge\n/usr/bin/env stays")
	if got := s.hub.Commands(); len(got) > 0 {
		t.Errorf("GitLab carried out %v", got)
	}
	s.hub.Edit(s.app, 1, object{"title": "Money", "description": "Mine before.\n\n" + text + "\n\nMine after."})
	late := sync.OnceFunc(func() { s.hub.Edit(s.app, 1, object{"description": "Late. " + s.described()}) })
	s.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "PUT" && !done {
			late()
		}
		return false
	})
	s.publish(object{"title": "Other", "description": "Second."})
	text = s.described()
	if !strings.HasPrefix(text, "Late. Mine before.\n\n<!-- support-agent:start -->\n\nSecond.") || !strings.HasSuffix(text, "<!-- support-agent:end -->\n\nMine after.") || strings.Contains(text, "First.") || s.request()["title"] != "Money" {
		t.Errorf("the merge request %v now says %s", s.request()["title"], text)
	}
	s.write("a.txt", "changed again\n")
	broken := text + "\n<!-- support-agent:start -->"
	s.hub.Edit(s.app, 1, object{"description": broken})
	s.stopped(nil, "are broken or doubled")
	if s.described() != broken {
		t.Error("a broken description was changed")
	}
}

func TestNobodyBorrowsTheRightsOfTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-31")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(object{"description": "First."})
	text := s.described()
	s.write("a.txt", "changed again\n")
	for _, theirs := range []string{"```\n" + text + "\n/merge\n```", text + "\r\n  /approve now\r\n", "/clo\rse\n\n" + text, text + "\n/merge\f"} {
		s.hub.Edit(s.app, 1, object{"description": theirs})
		s.stopped(nil, "GitLab would carry out")
		if s.described() != theirs || len(s.hub.Commands()) > 0 {
			t.Errorf("GitLab carried out %q from %q", s.hub.Commands(), theirs)
		}
	}
	s.hub.Edit(s.app, 1, object{"description": "Run /merge or\n/usr/bin/env\n\n" + text})
	s.publish(object{"description": "Second.\n/merge\f"})
	s.contains(s.described(), "/usr/bin/env\n\n<!--", "Second.\n\\/merge")
	if got := s.hub.Commands(); len(got) > 0 {
		t.Errorf("GitLab carried out %q", got)
	}
}

func TestTheModelHidesNothingBelowItsText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-7")
	s := newShop(t)
	for i, c := range [][2]string{
		{"Text <!-- open", "Text < !-- open\n\n## How"},
		{"<?php open", "< ?php open\n\n## How"},
		{"```sh\nmake\n~~~", "\n~~~\n```\n\n## How"},
		{"~~~~\nmake\n~~~", "\n~~~\n~~~~\n\n## How"},
		{"```sh\nmake\n```\nand ```a `b` c", "and ```a `b` c\n\n## How"},
		{"```a`b", "```a`b\n\n## How"},
		{"one\r```\rtwo", "one\n```\ntwo\n```\n\n## How"},
		{"<DETAILS open><summary>x</summary>\n<details>\n</details>", "</details>\n\n</details>\n\n## How"},
		{"<details>\n<pre>", "<pre>\n\n</pre>\n\n</details>\n\n## How"},
		{"<style>\n</details>", "</details>\n\n</style>\n\n## How"},
	} {
		s.write("a.txt", fmt.Sprintf("changed %d\n", i))
		s.publish(object{"description": c[0], "planDeviations": []object{{"file": "app/a.txt", "reason": "<details>"}}})
		s.contains(s.described(), c[1], "## Changes beyond the plan\n\n- `a.txt` (not in the plan): <details>\n\n</details>\n\n## Independent review\n\n")
	}
}

func TestTheTextIsReadRightBeforeItIsWritten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-8", "PUB-17")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(nil)
	during := func(edit object) {
		once := sync.OnceFunc(func() { s.hub.Edit(s.app, 1, edit) })
		s.forge.git.SetLost(func(done bool) bool {
			once()
			return false
		})
	}
	updates := func() (n int) {
		for _, w := range s.writes() {
			if strings.HasPrefix(w, "PUT") {
				n++
			}
		}
		return n
	}
	s.write("a.txt", "changed again\n")
	during(object{"description": "Mine. " + s.described()})
	s.publish(object{"description": "Second."})
	if text := s.described(); !strings.HasPrefix(text, "Mine. <!--") || !strings.Contains(text, "Second.") || updates() != 1 {
		t.Errorf("%d updates, and the merge request says %s", updates(), text)
	}
	s.write("a.txt", "changed once more\n")
	during(object{"state": "merged"})
	s.refused("publish", change(nil), "is merged. A further change needs a new thread")
	if updates() != 1 {
		t.Error("a merged merge request was updated")
	}
}

const (
	still = "\x89PNG\x0D\x0A\x1A\x0A"
	movie = "\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
)

func (s *shop) picture(name, content string) string {
	s.T.Helper()
	dir := filepath.Join(s.box().Root, ".media")
	s.Must(os.MkdirAll(dir, 0o755))
	s.Must(os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644))
	return name
}

func TestPicturesAreShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-9", "PUB-26")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	before, after, film := s.picture("screenshot-1.png", still), s.picture("screenshot-2.png", still), s.picture("video-3.mp4", movie)
	shown := func(names ...string) (out []object) {
		for _, name := range names {
			out = append(out, object{"name": name, "caption": "Of " + name})
		}
		return out
	}
	s.stopped(object{"media": shown("screenshot-9.png")}, "screenshot-9.png cannot be attached")
	s.stopped(object{"media": shown(s.picture("screenshot-4.png", "KEY=value"))}, "it is neither a PNG picture nor an MP4 video")
	s.stopped(object{"media": shown(before, before)}, "it is named twice")
	s.stopped(object{"media": shown(before, before, before, before, before)}, "The call was not made")
	s.stopped(object{"media": []object{{"name": before, "caption": strings.Repeat("x", 81)}}}, "The call was not made")
	s.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		return done && strings.HasSuffix(c.Path, "/uploads") && len(s.hub.Uploads()) == 2
	})
	s.contains(s.publish(object{"media": shown(before, after, film)}), "Not attached: screenshot-2.png: ")
	s.contains(s.described(), "**Of screenshot-1.png**\n\n![screenshot-1.png](/uploads/", "**Of video-3.mp4**\n\n![video-3.mp4](/uploads/")
	s.publish(object{"media": shown(before, after, film)})
	if got := s.hub.Uploads(); len(got) != 3 || string(got[2].Data) != movie {
		t.Errorf("%d uploads: %v", len(got), got)
	}
	if strings.Contains(s.described(), after) {
		t.Error("a picture that GitLab did not confirm is shown")
	}
}

func TestOnlyRecordingsOfAScriptAreShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-37")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.sh(`mkdir -p .acceptance/run; printf '\x1a\x45\xdf\xa3KEY=value' > .acceptance/run/before.webm; printf '\x89PNG\r\n\x1a\nKEY=value' > .acceptance/notes.png; cp .acceptance/run/before.webm b.webm; ln -s /etc/hostname .acceptance/link.webm; mkfifo .acceptance/pipe.webm`)
	if got := s.sh("git status --short"); strings.Contains(got, ".acceptance") {
		t.Errorf("Git shows the recordings: %s", got)
	}
	for file, words := range map[string]string{
		"b.webm": "it does not lie in app/.acceptance/", ".acceptance/../b.webm": "it does not lie in app/.acceptance/", ".acceptance/notes.png": "it is no WebM or MP4 recording",
		".acceptance/run/before.webm": "it cannot be converted", ".acceptance/link.webm": "leads out of the checkout", ".acceptance/pipe.webm": "it is no regular file", ".acceptance/never.webm": "not found",
	} {
		s.stopped(object{"media": []object{{"name": "app/" + file, "caption": "Before"}}}, words)
	}
	s.sh("rm b.webm")
	s.publish(nil)
	if got := s.hub.Uploads(); len(got) != 0 {
		t.Errorf("the uploads are %v", got)
	}
	if got := s.git("git ls-tree -r --name-only " + s.branch()); got != "a.txt\nb.txt" {
		t.Errorf("the branch holds %q", got)
	}
}

var row = regexp.MustCompile("(?m)^\\| `.*$")

func TestHowItWasVerified(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-10", "PUB-12")
	s := newShop(t)
	s.planned(`{"checks":[{"cwd":"app","command":"grep changed a.txt"},{"cwd":"app/lib","command":"make lint"}]}`)
	verify := func(command string) { s.T.Helper(); s.result("verify", object{"command": command}) }
	verify("grep changed a.txt")
	verify("grep never a.txt")
	verify("grep one a.txt")
	s.write("a.txt", "changed\n")
	s.stopped(nil, "`grep changed a.txt`: failed, run only before the change")
	verify("grep changed a.txt")
	verify("grep never a.txt")
	verify("grep one a.txt")
	s.stopped(nil, "`grep one a.txt`: failed")
	s.write("b.txt", "more\n")
	verify("test -f b.txt")
	text := s.publish(object{"failures": []object{{"command": "grep  one a.txt", "reason": "The word is\ngone on purpose."}}})
	s.contains(text, "Not verified on the published files: `grep changed a.txt`: passed, files changed since", "`make lint` in `lib`: not run")
	if got, want := strings.Join(row.FindAllString(s.described(), -1), "\n"), strings.Join([]string{
		"| `grep never a.txt` | failed, files changed since | failed |",
		"| `grep one a.txt` | failed, files changed since | passed |",
		"| `make lint` in `lib` | not run |  |",
		"| `grep changed a.txt` | passed, files changed since | failed |",
		"| `test -f b.txt` | passed |  |",
	}, "\n"); got != want {
		t.Errorf("the checks are\n%s\nwant\n%s", got, want)
	}
	s.contains(s.described(), "- `grep one a.txt`: The word is gone on purpose.")
}

func TestTheResultOfTheseFilesCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-10", "PUB-12")
	s := newShop(t)
	verify := func(command, cwd string) { s.T.Helper(); s.result("verify", object{"command": command, "cwd": cwd}) }
	s.sh("mkdir lib; echo x > lib/x")
	s.write("a.txt", "right\n")
	verify("grep right a.txt", "")
	s.write("a.txt", "wrong\n")
	verify("grep right a.txt", "")
	s.stopped(nil, "`grep right a.txt`: failed")
	s.write("a.txt", "right\n")
	s.publish(nil)
	s.contains(s.described(), "| `grep right a.txt` | passed |  |")
	verify("echo made >> made.txt; false", "")
	s.sh("rm made.txt")
	verify("grep right a.txt", "")
	verify("grep  right a.txt", "")
	verify("test -f x", "lib")
	verify("test -f x", "./lib/")
	verify("test -f gone # "+strings.Repeat("long ", 30), "")
	s.stopped(nil, "`echo made >> made.txt; false`: failed, files changed since")
	name := regexp.MustCompile("`test -f gone[^`]*…`").FindString(s.result("publish", change(nil)).Text)
	if name == "" {
		t.Fatal("the refusal does not name the long check")
	}
	s.publish(object{"failures": []object{{"command": "echo made >> made.txt; false", "reason": "It always fails."}, {"command": name, "reason": "The file is gone."}}})
	if got, want := strings.Join(row.FindAllString(s.described(), -1), "\n"), strings.Join([]string{
		"| `echo made >> made.txt; false` | failed, files changed since |  |",
		"| " + name + " | failed |  |",
		"| `grep right a.txt` | passed |  |",
		"| `grep right a.txt` | passed |  |",
		"| `test -f x` in `lib` | passed |  |",
	}, "\n"); got != want {
		t.Errorf("the checks are\n%s\nwant\n%s", got, want)
	}
	s.contains(s.described(), "`: It always fails.", "`: The file is gone.")
	s.refused("verify", object{"command": "true", "cwd": "../"}, "is outside of app")
}

func TestWhatThePlanDidNotSay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-11", "PUB-26")
	s := newShop(t)
	s.planned(`{"changes":[{"file":"app/a.txt"},{"file":"app/b.txt"}]}`)
	s.write("a.txt", "changed\n")
	s.write("new.txt", "new\n")
	s.write("other.txt", "new\n")
	s.write("go.sum", "x\n")
	s.contains(s.publish(object{"planDeviations": []object{{"file": "app/new.txt", "reason": "The helper lives here."}}}), `The merge request shows "no reason given" for b.txt, other.txt`)
	s.contains(s.described(), "## Changes beyond the plan\n\n- `b.txt` (planned, unchanged): no reason given\n- `new.txt` (not in the plan): The helper lives here.\n- `other.txt` (not in the plan): no reason given\n\n")
	s.sh("for i in $(seq 200); do echo x > file-with-a-long-name-$i; done")
	for i := range 90 {
		s.exec("insert into checks (conversation_id, checkout, dir, command, tree, run_id, passed, result, ended_at) values ($1, 'app', 'app', $2, '', $3, true, '', now())", s.run.ConversationID, fmt.Sprintf("%0110d", i), s.run.ID)
	}
	s.publish(object{"description": strings.Repeat("d", 8000)})
	text := s.described()
	s.contains(text, strings.Repeat("d", 8000))
	if !regexp.MustCompile(`… and \d+ more files`).MatchString(text) || !regexp.MustCompile(`… and \d+ more checks`).MatchString(text) || len([]rune(text)) > 21_000 {
		t.Errorf("a description of %d characters does not say what it leaves out", len(text))
	}
}

func TestAConflictWithTheTargetIsTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-14")
	s := newShop(t)
	s.write("a.txt", "mine\n")
	s.forge.git.Commit("group/app", "main", map[string]string{"a.txt": "theirs\n", "b.txt": "theirs\n"})
	s.contains(s.publish(nil), "merge request !1 ", "It conflicts with what is on main by now, in a.txt. A person has to resolve that")
}

func TestWhatAPersonChangedStopsIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-16", "PUB-17", "PUB-19", "PUB-20")
	for name, c := range map[string]struct {
		change func(s *shop)
		words  string
	}{
		"another commit": {func(s *shop) { s.forge.git.Commit("group/app", s.branch(), map[string]string{"x": "x"}) }, `somebody else pushed to the branch`},
		"merged":         {func(s *shop) { s.hub.Edit(s.app, 1, object{"state": "merged"}) }, "is merged. A further change needs a new thread"},
		"closed": {func(s *shop) {
			s.hub.Edit(s.app, 1, object{"state": "closed", "closed_by": fakegitlab.Person(1, "person")})
		}, "a person closed the merge request !1"},
		"another target": {func(s *shop) { s.hub.Edit(s.app, 1, object{"target_branch": "develop"}) }, "merges into develop now, and the confirmed plan says main"},
		"deleted":        {func(s *shop) { s.hub.Forget(s.app) }, "the merge request !1 of this thread does not exist any more"},
		"no branch":      {func(s *shop) { s.git("git update-ref -d refs/heads/" + s.branch()) }, "which this thread published before, was deleted"},
		"no target":      {func(s *shop) { s.git("git update-ref -d refs/heads/main") }, "the branch main, into which the plan wants to merge, does not exist any more"},
		"refused push":   {func(s *shop) { s.hook("echo 'GitLab: This branch is protected.' >&2; exit 1") }, "GitLab refused the push to support-agent/"},
		"at the last moment": {func(s *shop) {
			s.forge.git.SetLost(func(done bool) bool {
				if !done {
					s.forge.git.SetLost(nil)
					s.forge.git.Commit("group/app", s.branch(), map[string]string{"x": "x"})
				}
				return false
			})
		}, "somebody else pushed to the branch"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newShop(t)
			s.write("a.txt", "changed\n")
			s.publish(nil)
			s.write("a.txt", "changed again\n")
			c.change(s)
			before := s.writes()
			out := s.result("publish", change(nil))
			if !out.Error || !strings.Contains(out.Text, c.words) || !strings.Contains(out.Text, "nothing was published") {
				t.Errorf("the model reads %q, want %q", out.Text, c.words)
			}
			if after := s.writes(); len(after) != len(before) {
				t.Errorf("GitLab got %v", after[len(before):])
			}
			if name == "refused push" && !strings.Contains(out.Text, "This branch is protected.") {
				t.Errorf("the reason is missing in %q", out.Text)
			}
			if strings.HasPrefix(c.words, "somebody") && !strings.Contains(out.Text, `("change `+s.branch()+`" by a)`) {
				t.Errorf("whose commit it is is missing in %q", out.Text)
			}
			own := 1
			if name == "no branch" {
				own = 0
			}
			if got := s.git("git log --all --format=%an%n%s"); strings.Count(got, "Lumi") != own {
				t.Errorf("the project has the commits %s", got)
			}
		})
	}
	t.Run("refused merge request", func(t *testing.T) {
		s := newShop(t)
		s.write("a.txt", "changed\n")
		s.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
			if c.Method == "POST" {
				return &fakegitlab.Fault{Status: 422, Body: `{"message":["Title is not in the form the project wants"]}`}
			}
			return nil
		})
		s.refused("publish", change(nil), "is on the branch "+s.branch()+" of group/app at GitLab, but the work on its merge request did not finish: GitLab refused it (HTTP 422): Title is not in the form the project wants")
		s.hub.SetFault(nil)
		s.publish(nil)
		if n := len(s.commits()); n != 1 {
			t.Errorf("%d commits, want one", n)
		}
	})
}

func TestACommitOnTopOfOursIsTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-16")
	pushed := func(t *testing.T, crash bool) (*shop, string) {
		s := newShop(t)
		s.write("a.txt", "changed\n")
		ctx, cut := context.WithCancel(t.Context())
		defer cut()
		follow := sync.OnceFunc(func() { s.forge.git.Commit("group/app", s.branch(), map[string]string{"x": "x"}) })
		s.forge.git.SetLost(func(done bool) bool {
			if done {
				follow()
				if crash {
					cut()
				}
			}
			return done
		})
		out, _ := s.try(ctx, s.key(), "publish", change(nil))
		s.forge.git.SetLost(nil)
		return s, out.Text
	}
	told := func(s *shop, text string) {
		s.T.Helper()
		own := s.commits()[1]
		s.contains(text, "the commit "+own[:12]+" of this thread is on its branch at GitLab, but its merge request was not touched", "somebody else pushed to the branch")
		if strings.Contains(text, "nothing was published") {
			s.T.Errorf("the model reads that nothing was published: %q", text)
		}
	}
	t.Run("at once", func(t *testing.T) {
		s, text := pushed(t, false)
		told(s, text)
		s.contains(s.result("publish", change(nil)).Text, "nothing was published: somebody else pushed")
	})
	t.Run("after a crash", func(t *testing.T) {
		s, _ := pushed(t, true)
		s.start()
		s.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
			if strings.HasSuffix(c.Path, "/refs") {
				return &fakegitlab.Fault{Status: 500}
			}
			return nil
		})
		s.contains(s.result("publish", change(nil)).Text, "it is not known whether the commit "+s.commits()[1][:12]+" of this thread is on the branch", "somebody else pushed")
		s.hub.SetFault(nil)
		told(s, s.result("publish", change(nil)).Text)
	})
	t.Run("in place of ours", func(t *testing.T) {
		s := newShop(t)
		s.write("a.txt", "changed\n")
		s.forge.git.SetLost(func(done bool) bool {
			if done {
				s.git("git update-ref -d refs/heads/" + s.branch())
				s.forge.git.Commit("group/app", s.branch(), map[string]string{"x": "x"})
			}
			return done
		})
		s.refused("publish", change(nil), "nothing was published: somebody else pushed")
	})
}

func TestThePlanCountsUntilThePush(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-3")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if done && strings.HasSuffix(c.Path, "/merge_requests") {
			s.exec("update plans set confirmed_at = null")
		}
		return false
	})
	s.stopped(nil, "nothing was published: the plan is not confirmed any more")
	if n := s.forge.git.Pushes; n != 0 {
		t.Errorf("%d pushes", n)
	}
}

func TestAProjectThatMovedIsPublished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-18")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(nil)
	s.write("a.txt", "changed again\n")
	s.hub.Move(s.app, "team/shop")
	s.contains(s.publish(nil), "Published team/shop: ", "merge request !1 ")
	if n := len(s.commits()); n != 2 {
		t.Errorf("%d commits at the new place, want 2", n)
	}
	s.end()
	s.Clock.Advance(2 * time.Hour)
	s.svc.Sweep(t.Context())
	s.Must(os.RemoveAll(s.depot.Dir))
	s.hub.Move(s.app, "team/store")
	s.again()
	s.write("b.txt", "changed\n")
	s.contains(s.publish(nil), "Published team/store: ", "merge request !1 ")
	if got := s.git("git show " + s.branch() + ":a.txt"); got != "changed again" || len(s.commits()) != 3 {
		t.Errorf("after the second move there are %d commits, and a.txt holds %q", len(s.commits()), got)
	}
}

func TestANewCloneTakesNothingBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-27")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(nil)
	s.end()
	s.Clock.Advance(31 * 24 * time.Hour)
	s.svc.Sweep(t.Context())
	s.again()
	s.use("clone_repository", object{"project": "group/app"})
	s.write("b.txt", "changed\n")
	s.stopped(nil, "the sandbox has a new clone of group/app, which lacks the changes this thread published before")
}

func TestWhatIsTooLargeIsNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-28")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.sh("head -c 17000000 /dev/zero > big.bin; git init -q inner; git -C inner -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m x")
	s.contains(s.publish(nil), "Not in the commit, because of their size or as a repository of their own: big.bin (16 MiB), inner (a repository of its own).")
	if got := s.git("git diff --name-only main " + s.branch()); got != "a.txt" {
		t.Errorf("the commit holds %s", got)
	}
}

func TestAFileThatOutgrewTheLimitIsInNoState(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-44")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.sh("echo begun | tee b.txt > server.log")
	s.contains(s.publish(nil), "Published group/app")
	if got := s.git("git diff --name-only main " + s.branch()); got != "a.txt\nb.txt\nserver.log" {
		t.Fatalf("the first commit holds %s", got)
	}
	s.sh("head -c 17000000 /dev/zero | tee b.txt > server.log")
	s.contains(s.publish(nil), "Not in the commit, because of their size or as a repository of their own: b.txt (16 MiB), server.log (16 MiB).")
	if got := s.git("git diff --name-only main " + s.branch()); got != "a.txt" {
		t.Errorf("the commit holds %s", got)
	}
}

func TestACutPublicationIsFinished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-21")
	for moment := 1; ; moment++ {
		s := newShop(t)
		s.write("a.txt", "changed\n")
		in, key := change(object{"media": []object{{"name": s.picture("screenshot-1.png", still), "caption": "After"}}}), s.key()
		ctx, crash := context.WithCancel(t.Context())
		var mu sync.Mutex
		count := 0
		passes := func() bool {
			mu.Lock()
			defer mu.Unlock()
			if count++; count == moment {
				crash()
			}
			return count < moment
		}
		s.hub.SetLost(func(fakegitlab.Call, bool) bool { return !passes() })
		s.forge.git.SetLost(func(bool) bool { return !passes() })
		s.try(ctx, key, "publish", in)
		s.hub.SetLost(nil)
		s.forge.git.SetLost(nil)
		mu.Lock()
		all := count
		mu.Unlock()
		if all < moment {
			crash()
			if moment < 20 {
				t.Errorf("a publication has only %d moments", all)
			}
			return
		}
		s.start()
		out, err := s.try(t.Context(), key, "publish", in)
		s.Must(err)
		if out.Error || len(s.hub.Requests(s.app)) != 1 || len(s.commits()) != 1 || s.git("git log --all --format=%an | grep -c Lumi") != "1" {
			t.Errorf("cut at moment %d: %d merge requests, %d commits, %q", moment, len(s.hub.Requests(s.app)), len(s.commits()), out.Text)
		}
	}
}

func TestABrokenPublicationIsNotDenied(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-21")
	for name, c := range map[string]struct {
		lose  func(s *shop, cut func())
		words string
	}{
		"after the push": {func(s *shop, cut func()) {
			s.hub.SetLost(func(c fakegitlab.Call, _ bool) bool {
				if c.Method == "POST" {
					cut()
				}
				return c.Method == "POST"
			})
		}, "is at GitLab, and whether its merge request shows that is not known"},
		"during the push": {func(s *shop, cut func()) {
			s.forge.git.SetLost(func(done bool) bool {
				if done {
					cut()
				}
				return done
			})
		}, "reached GitLab is not known"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newShop(t)
			s.write("a.txt", "changed\n")
			ctx, cut := context.WithCancel(t.Context())
			defer cut()
			c.lose(s, cut)
			s.try(ctx, s.key(), "publish", change(nil))
			s.hub.SetLost(nil)
			s.forge.git.SetLost(nil)
			s.start()
			denied := func(edit object, why string) {
				t.Helper()
				text := s.result("publish", change(edit)).Text
				s.contains(text, "this call published nothing: ", why, "An earlier publish of this thread broke off: ", s.commits()[0][:12], c.words)
				if strings.Contains(text, "nothing was published") {
					t.Errorf("the model reads that nothing was published: %q", text)
				}
			}
			denied(object{"media": []object{{"name": "screenshot-9.png", "caption": "x"}}}, "screenshot-9.png cannot be attached")
			s.hub.SetFault(func(fakegitlab.Call) *fakegitlab.Fault { return &fakegitlab.Fault{Status: 503} })
			denied(nil, "")
			s.hub.SetFault(nil)
			s.contains(s.publish(nil), "merge request !1 ")
			if n := len(s.commits()); n != 1 {
				t.Errorf("%d commits, want one", n)
			}
		})
	}
}

func TestAChangeThatWasTakenBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-1")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(nil)
	s.write("a.txt", "one\n")
	s.stopped(nil, "nothing was published: the files of group/app are as they were cloned, but the merge request !1 still holds the change published before")
}

func TestPublishedFilesSurviveTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-29")
	s := newShop(t)
	s.write("a.txt", "stored\n")
	s.end()
	s.again()
	s.write("a.txt", "published\n")
	s.publish(nil)
	s.box().Kill()
	s.write("b.txt", "later\n")
	s.publish(nil)
	if got := s.git("git show " + s.branch() + ":a.txt"); got != "published" {
		t.Errorf("after the sandbox was lost the branch holds %q", got)
	}
}

func TestAnUnknownOutcomeIsLookedUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-22")
	push := func(after bool) func(s *shop) {
		return func(s *shop) { s.forge.git.SetLost(func(done bool) bool { return done == after }) }
	}
	call := func(method string, after bool) func(s *shop) {
		return func(s *shop) {
			s.hub.SetLost(func(c fakegitlab.Call, done bool) bool { return c.Method == method && done == after })
		}
	}
	for name, c := range map[string]struct {
		lose  func(s *shop)
		words string
	}{
		"push that arrived": {push(true), ""},
		"push with half an answer": {func(s *shop) {
			s.forge.git.SetAnswer(func(raw []byte) ([]byte, bool) { return raw[:len(raw)/2], true })
		}, ""},
		"push that did not":        {push(false), "it is not known whether the commit reached support-agent/"},
		"new request that arrived": {call("POST", true), ""},
		"new request that did not": {call("POST", false), "it is not known whether the merge request was opened"},
		"update that arrived":      {call("PUT", true), ""},
		"update that did not":      {call("PUT", false), "it is not known whether the update of the merge request !1 "},
		"update with a server error": {func(s *shop) {
			s.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
				if c.Method == "PUT" {
					return &fakegitlab.Fault{Status: 502}
				}
				return nil
			})
		}, "it is not known whether the update of the merge request !1 "},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newShop(t)
			s.write("a.txt", "changed\n")
			commits := 1
			if strings.HasPrefix(name, "update") {
				s.publish(nil)
				s.write("a.txt", "changed again\n")
				commits = 2
			}
			c.lose(s)
			out := s.result("publish", change(nil))
			if out.Error != (c.words != "") || !strings.Contains(out.Text, c.words) {
				t.Errorf("the model reads %q, want %q", out.Text, c.words)
			}
			s.hub.SetLost(nil)
			s.hub.SetFault(nil)
			s.forge.git.SetLost(nil)
			s.contains(s.publish(nil), "merge request !1 ")
			if n := len(s.commits()); n != commits || !strings.Contains(s.described(), s.commits()[0]) {
				t.Errorf("%d commits, want %d, and the merge request says %s", n, commits, s.described())
			}
		})
	}
}

func TestOnlyOwnRequestsAreClosed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-23")
	s := newShop(t)
	s.refused("close_merge_request", object{}, "no tool named")
	s.write("a.txt", "changed\n")
	s.publish(nil)
	state := func(want string) {
		t.Helper()
		if got := s.request()["state"]; got != want {
			t.Errorf("the merge request is %v, want %s", got, want)
		}
	}
	s.exec("update plans set confirmed_at = null")
	s.refused("close_merge_request", object{"project": "group/other"}, "group/other has no merge request in this thread; its merge requests are in group/app.")
	s.contains(s.use("close_merge_request", object{"project": "app"}), "Closed the merge request !1 of group/app")
	state("closed")
	s.contains(s.use("close_merge_request", object{}), "is already closed")
	s.exec("update plans set confirmed_at = now()")
	s.write("a.txt", "changed again\n")
	s.stopped(nil, "was closed from this thread. If the requester wants it back, call reopen_merge_request first")
	s.contains(s.use("reopen_merge_request", object{}), "Reopened the merge request !1 of group/app")
	state("opened")
	s.hub.Edit(s.app, 1, object{"state": "closed", "closed_by": fakegitlab.Person(1, "person")})
	s.contains(s.use("reopen_merge_request", object{}), "a person closed the merge request !1")
	state("closed")
	s.hub.Edit(s.app, 1, object{"state": "merged"})
	s.contains(s.use("close_merge_request", object{}), "is merged; it stays as it is")
	state("merged")
}

func TestARequestWithoutAnAnswerIsClosed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-23")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	ctx, cut := context.WithCancel(t.Context())
	defer cut()
	s.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method == "POST" && done {
			cut()
		}
		return c.Method == "POST" && done
	})
	s.try(ctx, s.key(), "publish", change(nil))
	s.hub.SetLost(nil)
	s.contains(s.use("close_merge_request", object{}), "Closed the merge request !1 of group/app (https://gitlab.example.com/group/app/-/merge_requests/1)")
	if got := s.request()["state"]; got != "closed" {
		t.Errorf("the merge request is %v", got)
	}
}

func TestARefusedPushIsNoPublication(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-15")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.publish(nil)
	s.contains(s.svc.Aside(t.Context(), s.run), "The change of `group/app` is published")
	s.over()
	s.again()
	s.write("a.txt", "changed again\n")
	s.hook("exit 1")
	s.stopped(nil, "GitLab refused the push")
	if text := s.svc.Aside(t.Context(), s.run); text != "" {
		t.Errorf("a run whose push was refused says %q", text)
	}
}

func TestMissingRightsAreNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-24")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.hub.SetToken("synthetic-git-password", "read_api", "write_repository")
	s.stopped(nil, "lacks the scope api")
	s.hub.SetToken("synthetic-git-password", "api")
	s.hub.SetRole(20)
	s.stopped(nil, "has the role Reporter in group/app, and a merge request needs at least Developer")
	s.hub.SetRole(0)
	s.stopped(nil, "the bot's GitLab user is no member of group/app, and a merge request needs at least the role Developer")
	s.hub.SetRole(30)
	s.app.Data["archived"] = true
	s.stopped(nil, "group/app is archived, so nothing in it can be changed")
}

func (f *flow) onGitLab() *fakegitlab.Project {
	f.T.Helper()
	f.halt()
	f.join()
	f.forge.ids = map[string]string{"group/app": fakegitlab.Host + ":100"}
	app := f.hub.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": 100, "path_with_namespace": "group/app"}})
	f.halt = nil
	f.serve()
	return app
}

func TestANoticeNamesWhatWasPublished(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-15", "PLN-21")
	begin := func(t *testing.T) (*flow, *fakegitlab.Project) {
		var f *flow
		f = newFlow(t, planner(func(q asked) move {
			switch {
			case strings.HasPrefix(q.last, "Wrote "):
				return move{tool: "publish", in: change(nil)}
			case strings.HasPrefix(q.last, "Published "):
				f.Posted(q.For.Thread, "✓ Publish merge request")
				return says("")
			case strings.Contains(q.last, "it is not known whether"):
				return says("")
			}
			return written(q)
		}))
		return f, f.onGitLab()
	}
	t.Run("published", func(t *testing.T) {
		f, _ := begin(t)
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.Say(rig.Requester, root, "Confirm plan")
		f.Posted(root, "I stopped before writing an answer.", "The change of", "https://gitlab.example.com/group/app/-/merge_requests/1")
	})
	t.Run("unknown", func(t *testing.T) {
		f, _ := begin(t)
		f.forge.git.SetLost(func(done bool) bool { return !done })
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.Say(rig.Requester, root, "Confirm plan")
		f.Posted(root, "I stopped before writing an answer.", "it is not known whether it reached GitLab", "support-agent/")
	})
	t.Run("stopped", func(t *testing.T) {
		f, app := begin(t)
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		stop := sync.OnceFunc(func() {
			f.Say(rig.Colleague, root, "stop")
			rig.Eventually(t, "the stop", func() bool { return f.count("runs where outcome = 'canceled'") == 1 })
		})
		f.forge.git.SetLost(func(done bool) bool {
			if done {
				stop()
			}
			return false
		})
		f.waits(root)
		f.Say(rig.Requester, root, "Confirm plan")
		f.Posted(root, "Stopped by", "support-agent/")
		f.quiet(root)
		if n := len(f.hub.Requests(app)); n != 0 {
			t.Errorf("a stopped run opened %d merge requests", n)
		}
	})
}
