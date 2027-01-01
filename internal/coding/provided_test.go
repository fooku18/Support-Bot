//go:build linux

package coding_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b *bench) share(name, content string) (id string) {
	b.T.Helper()
	d := draft(b.thread.Thread, "here it is")
	d.Files = []fakeslack.File{{Name: name, MIME: "text/csv", Data: []byte(content)}}
	ts := b.Slack.Send(d)
	m, _ := b.Slack.Message(rig.Channel, ts)
	id = m.Files[0].ID
	b.exec("insert into attachments (conversation_id, file_id, name, mime, bytes, message_ts) values ($1, $2, $3, 'text/csv', $4, $5)", b.run.ConversationID, id, name, len(content), ts)
	return id
}

func (b *bench) app() {
	b.T.Helper()
	b.project("group/app", map[string]string{"a.txt": "one\n", ".gitignore": "*.log\n"})
	b.use("clone_repository", object{"project": "group/app"})
}

func (b *bench) provided(id string) string {
	b.T.Helper()
	return b.use("provide_attachment", object{"file_id": id})
}

func (b *bench) renewed() {
	b.T.Helper()
	b.end()
	b.Clock.Advance(2 * time.Hour)
	b.svc.Sweep(b.T.Context())
	if got := b.names(); len(got) > 0 {
		b.T.Fatalf("the sandboxes %q are left", got)
	}
	b.again()
}

func (b *bench) row(id string) (out string) {
	b.T.Helper()
	b.Must(b.DB.QueryRow(context.Background(), `select case when gone then 'gone' when placed = '' then 'expected' when placed = s.name then 'placed' else 'elsewhere' end
		from provided_files f join sandboxes s using (conversation_id) where conversation_id = $1 and file_id = $2`, b.run.ConversationID, id).Scan(&out))
	return out
}

func (b *bench) has(tool string, r run.Run) bool {
	b.T.Helper()
	offered, err := b.svc.Offer(b.T.Context(), r, settings.Channel{})
	b.Must(err)
	for _, t := range offered.Tools {
		if t.Name == tool {
			return true
		}
	}
	return false
}

func TestAFileOfTheThreadInTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-46")
	b := newBench(t)
	b.app()
	const name = "provide_attachment"
	if !b.has(name, b.run) {
		t.Error("the tool is not offered under a confirmed plan")
	}
	for _, kind := range []string{run.Repair, run.Comment} {
		narrow := b.run
		narrow.Kind = kind
		if b.has(name, narrow) || !b.has("exec", narrow) {
			t.Errorf("a request of the kind %s is offered the wrong tools", kind)
		}
	}
	secret := "glpat-" + strings.Repeat("a1B2c3", 4)
	content := "\xef\xbb\xbfid,price\n1,2\ntoken=" + secret
	id := b.share("new prices.csv", content)
	for _, in := range []object{{}, {"file_id": "F0NONE"}} {
		b.contains(b.use(name, in), `"id":"`+id+`"`, `"name":"new prices.csv"`)
	}
	if b.Count("select count(*) from provided_files") != 0 {
		t.Error("a list of the files counts as a file in the sandbox")
	}
	out := b.provided(id)
	at := filepath.Join(b.box().Root, ".attachments", id+"-new-prices.csv")
	b.contains(out, at, fmt.Sprintf("%d bytes, 3 lines", len(content)))
	if got := b.file(".attachments/" + id + "-new-prices.csv"); got != content {
		t.Errorf("the file holds %q", got)
	}
	shown := b.sh("cat " + at)
	b.contains(shown, "1,2\n")
	if strings.Contains(shown+b.Logged(), secret) {
		t.Errorf("the model or the log reads the secret: %s", shown)
	}
	b.refused("read_file", object{"path": "app/../.attachments/" + id + "-new-prices.csv"}, "")
	mine := b.run.ConversationID
	b.request()
	b.use("clone_repository", object{"project": "group/app"})
	if out := b.use(name, object{"file_id": id}); !strings.Contains(out, "no text file with that id") || strings.Contains(out, "new prices.csv") {
		t.Errorf("another thread reads %s", out)
	}
	if b.Count("select count(*) from provided_files where conversation_id <> $1", mine) != 0 {
		t.Error("another thread has the file")
	}
	b.exec("insert into provided_files (conversation_id, file_id, name, sha256, gone) select $1, 'F' || n, 'x', '', n % 2 = 0 from generate_series(1, 19) n", b.run.ConversationID)
	last, more := b.share("", "a\n"), b.share("21.csv", "b\n")
	b.exec("update provided_files set gone = true")
	b.contains(b.provided(last), "2 bytes, 1 lines")
	b.contains(b.provided(last), "2 bytes, 1 lines")
	b.refused(name, object{"file_id": more}, "has put 20 different files into its sandbox already")
	b.exec("update plans set confirmed_at = null")
	if b.has(name, b.run) {
		t.Error("the tool is offered before a plan is confirmed")
	}
}

func TestOnlyUsableTextIsPlaced(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-46")
	b := newBench(t)
	b.app()
	latin, gone, closed := b.share("latin.csv", "Stra\xdfe\n"), b.share("gone.csv", "x\n"), b.share("closed.csv", "x\n")
	b.Slack.DeleteFile(gone)
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "files.info" && p.Get("file") == closed {
			return &fakeslack.Fault{Error: "access_denied"}
		}
		return nil
	})
	for id, words := range map[string]string{latin: "not UTF-8 text", gone: "was deleted in Slack", closed: "Slack does not give this file"} {
		b.refused("provide_attachment", object{"file_id": id}, words)
	}
	if n := b.Count("select count(*) from provided_files"); n != 0 {
		t.Errorf("%d files count as placed", n)
	}
}

func TestANewSandboxGetsTheFileAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-47")
	b := newBench(t)
	b.app()
	kept, edited, deleted, closed := b.share("kept.csv", "kept\n"), b.share("edited.csv", "before\n"), b.share("deleted.csv", "deleted\n"), b.share("closed.csv", "closed\n")
	for _, id := range []string{kept, edited, deleted, closed} {
		b.provided(id)
	}
	b.Slack.ChangeFile(edited, []byte("after\n"))
	b.Slack.DeleteFile(deleted)
	b.renewed()
	status := http.StatusBadGateway
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "download" && p.Get("file") == closed {
			return &fakeslack.Fault{Status: status}
		}
		return nil
	})
	list := object{"command": "cat ../.attachments/*"}
	b.refused("exec", list, `the file "closed.csv" of the thread could not be placed again`)
	if got := b.row(closed); got != "expected" && got != "elsewhere" {
		t.Errorf("after a passing error the file is %s", got)
	}
	status = http.StatusForbidden
	first := b.use("exec", list)
	b.contains(first, "\nkept\n", `"closed.csv" of the thread is not in this sandbox any more: Slack does not give`)
	if strings.Contains(first, "deleted\n") || strings.Contains(first, "before\n") || strings.Contains(first, "after\n") {
		t.Errorf("the new sandbox has too much: %s", first)
	}
	if second := b.use("exec", list); strings.Contains(second, "any more") {
		t.Errorf("the model is told twice: %s", second)
	}
	for id, want := range map[string]string{kept: "placed", edited: "gone", deleted: "gone", closed: "gone"} {
		if got := b.row(id); got != want {
			t.Errorf("%s is %s, want %s", id, got, want)
		}
	}
	b.provided(edited)
	b.contains(b.use("exec", list), "after\n")
	b.refused("provide_attachment", object{"file_id": deleted}, "was deleted in Slack")
	b.renewed()
	again := b.use("exec", list)
	b.contains(again, "after\n", "kept\n")
	if strings.Contains(again, "any more") {
		t.Errorf("a file that was gone before is told again: %s", again)
	}
}

func TestTheModelIsToldOfFilesThatAreGone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-47")
	b := newBench(t)
	b.app()
	edited, deleted := b.share("edited.csv", "before\n"), b.share("deleted.csv", "x\n")
	b.provided(edited)
	b.provided(deleted)
	b.Slack.ChangeFile(edited, []byte("after\n"))
	b.Slack.DeleteFile(deleted)
	b.contains(b.sh("cat ../.attachments/*"), "before\n")
	b.renewed()
	b.contains(b.sh("ls ../.attachments; cat a.txt"), "This is a new sandbox", `"edited.csv" of the thread is not in this sandbox any more: Somebody edited it`, `"deleted.csv" of the thread is not in this sandbox any more: This file was deleted in Slack`, "\none\n")
}

type wire func(r *http.Request) (*http.Response, error)

func (w wire) RoundTrip(r *http.Request) (*http.Response, error) { return w(r) }

func TestTheDatabaseKnowsOfAFileBeforeTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-30", "SBX-47")
	for name, arrives := range map[string]bool{"a crash before the upload": false, "a crash after the upload": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			ctx, crash := context.WithCancel(t.Context())
			defer crash()
			var seen atomic.Int32
			b.wire = wire(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path != "/v1/attachment" || seen.Add(1) > 1 {
					return http.DefaultTransport.RoundTrip(r)
				}
				if n := b.Count("select count(*) from provided_files where placed = '' and not gone"); n != 1 {
					t.Errorf("%d files are known when the first byte leaves", n)
				}
				if n := b.Count("select count(*) from sandbox_caches where used_at = 'epoch'"); n != 1 {
					t.Errorf("%d caches are out of use when the first byte leaves", n)
				}
				if n := b.Count("select count(*) from checks where not wrote"); n != 0 {
					t.Errorf("%d earlier checks count when the first byte leaves", n)
				}
				if arrives {
					res, err := http.DefaultTransport.RoundTrip(r)
					b.Must(err)
					res.Body.Close()
				}
				crash()
				return nil, errors.New("the server is gone")
			})
			b.start()
			b.app()
			b.use("verify", object{"command": "true"})
			id := b.share("rows.csv", "1\n2\n")
			if out, err := b.try(ctx, b.key(), "provide_attachment", object{"file_id": id}); err == nil {
				t.Fatalf("the crash gives %+v", out)
			}
			if _, err := os.Stat(filepath.Join(b.box().Root, ".attachments", id+"-rows.csv")); (err == nil) != arrives {
				t.Errorf("the file in the sandbox: %v", err)
			}
			b.start()
			b.contains(b.sh("cat ../.attachments/"+id+"-rows.csv"), "1\n2\n")
			if got := b.row(id); got != "placed" {
				t.Errorf("the file is %s", got)
			}
		})
	}
}

func TestASandboxThatRefusesTheFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-47")
	b := newBench(t)
	var refuses atomic.Bool
	b.wire = wire(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/v1/attachment" && refuses.Load() {
			r.URL.Path = "/v1/restore"
		}
		return http.DefaultTransport.RoundTrip(r)
	})
	b.start()
	b.app()
	id := b.share("rows.csv", "1\n")
	refuses.Store(true)
	b.refused("provide_attachment", object{"file_id": id}, "the stored changes need their commit")
	if got := b.row(id); got != "gone" {
		t.Errorf("the file is %s", got)
	}
	b.sh("true")
	refuses.Store(false)
	b.provided(id)
	b.renewed()
	refuses.Store(true)
	b.contains(b.sh("cat a.txt"), `"rows.csv" of the thread is not in this sandbox any more: the stored changes need their commit`, "\none\n")
}

func TestADatabaseErrorIsNoRefusalOfTheFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-47")
	for name, again := range map[string]bool{"the first time": false, "in a new sandbox": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.app()
			id := b.share("rows.csv", "1\n")
			use, in, before := "provide_attachment", object{"file_id": id}, "expected"
			if again {
				b.provided(id)
				b.renewed()
				use, in, before = "exec", object{"command": "true"}, "elsewhere"
			}
			b.exec("create function not_stored() returns trigger language plpgsql as $$ begin raise exception 'the database stores nothing'; end $$")
			b.exec("create trigger not_stored before update of placed on provided_files for each row when (new.placed <> '') execute function not_stored()")
			if out := b.result(use, in); !out.Error {
				t.Errorf("the call succeeds: %s", out.Text)
			}
			if got := b.file(".attachments/" + id + "-rows.csv"); got != "1\n" {
				t.Errorf("the sandbox holds %q", got)
			}
			if got := b.row(id); got != before {
				t.Errorf("after the database error the file is %s, want %s", got, before)
			}
			b.exec("drop trigger not_stored on provided_files")
			if out := b.sh("cat ../.attachments/*"); !strings.Contains(out, "\n1\n") || strings.Contains(out, "any more") {
				t.Errorf("the next call reads %q", out)
			}
			if got := b.row(id); got != "placed" {
				t.Errorf("after the next call the file is %s, want placed", got)
			}
		})
	}
}

func TestACheckCountsForOneVersionOfAFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-7", "SBX-47")
	b := newBench(t)
	b.app()
	check := object{"command": "echo run >> count.log; ls ../.attachments; wc -l ../.attachments/* || true"}
	ran := func(want int, why string) {
		t.Helper()
		b.contains(b.use("verify", check), "The check succeeded")
		if got := strings.Count(b.file("app/count.log"), "run"); got != want {
			t.Errorf("%s: the check ran %d times, want %d", why, got, want)
		}
	}
	id := b.share("rows.csv", "1\n")
	ran(1, "without the file")
	ran(1, "again without the file")
	b.provided(id)
	ran(2, "with the file")
	b.provided(id)
	ran(2, "after the same version was placed again")
	b.Slack.ChangeFile(id, []byte("1\n2\n"))
	b.provided(id)
	ran(3, "with the second version")
	b.renewed()
	b.contains(b.use("verify", check), "passed already on exactly these files")
	b.Slack.DeleteFile(id)
	b.renewed()
	b.contains(b.use("verify", check), "The check succeeded", "[Recorded for the current files.]")
	if n := b.Count("select count(*) from checks where not wrote"); n != 1 {
		t.Errorf("%d results count for the sandbox without the file, want one", n)
	}
}

func TestAnEarlierCheckIsShownAsFromBeforeAnEdit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-7")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.use("verify", object{"command": "true"})
	s.provided(s.share("rows.csv", "1\n"))
	s.contains(s.publish(nil), "Not verified on the published files: ")
	s.use("verify", object{"command": "true"})
	if out := s.publish(nil); strings.Contains(out, "Not verified on the published files") {
		t.Errorf("a check after the file was placed does not count: %s", out)
	}
}

func TestPackagesOfAThreadWithAFileStayThere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-30", "SBX-47")
	b := newBench(t)
	b.app()
	shared := b.cache()
	b.provided(b.share("rows.csv", "1\n"))
	b.sh("mkdir -p $npm_config_cache; cp ../.attachments/* $npm_config_cache/")
	mine := *b
	b.renewed()
	b.sh("true")
	if got := b.cache(); got != "" {
		t.Errorf("the next sandbox of the thread has the cache %q", got)
	}
	b.exec("update provided_files set gone = true")
	b.renewed()
	b.sh("mkdir -p $npm_config_cache; echo x > $npm_config_cache/x")
	if got := b.cache(); got != "" {
		t.Errorf("after the file was deleted the thread has the cache %q", got)
	}
	b.end()
	b.request()
	b.use("clone_repository", object{"project": "group/app"})
	if got := b.cache(); got == "" || got == shared {
		t.Errorf("another thread has the cache %q", got)
	}
	b.end()
	if b.boxes.Caches[shared] {
		t.Error("the cache that held the file stays")
	}
	b.Clock.Advance(2 * time.Hour)
	b.svc.Sweep(t.Context())
	b.Clock.Advance(31 * 24 * time.Hour)
	b.svc.Sweep(t.Context())
	if n := b.Count("select count(*) from provided_files"); n != 0 {
		t.Errorf("after 30 days %d files are known", n)
	}
	b.thread, b.run = mine.thread, mine.run
	b.again()
	b.use("clone_repository", object{"project": "group/app"})
	if got := b.cache(); got == "" {
		t.Error("a thread whose work is forgotten gets no cache")
	}
	b.contains(b.use("exec", object{"command": "ls -A ../.attachments; echo end"}), ".\nend\n")
}

func csv(rows int) string {
	var b strings.Builder
	b.WriteString("item,price\n")
	for i := range rows {
		fmt.Fprintf(&b, "item %d,%d\n", i, i%90)
	}
	return b.String()
}

func (w *followed) withPrices(rows int) (id string) {
	w.T.Helper()
	w.says(func(q asked) move {
		switch {
		case q.has("route_to_coding"):
			return move{tool: "route_to_coding"}
		case !q.has("write_file") && strings.Contains(q.all(), "cloned group/app"):
			return move{tool: "propose_plan", in: proposal(nil)}
		case !q.has("write_file"):
			return move{tool: "clone_repository", in: object{"project": "group/app"}}
		case strings.HasPrefix(q.last, "The file is at "):
			at := strings.TrimSuffix(strings.Fields(q.last)[4], ":")
			return move{tool: "exec", in: object{"command": "tail -n +2 " + at + " | awk -F, '{n++; s+=$2} END {print n, s}' > price.go; cat price.go"}}
		case strings.HasPrefix(q.last, "The command succeeded"):
			return move{tool: "publish", in: change(nil)}
		case strings.HasPrefix(q.last, "Published "):
			return says(result("published it"))
		case strings.Contains(q.last, `"name":"prices.csv"`) && strings.Contains(q.last, `"files":`):
			return move{tool: "provide_attachment", in: object{"file_id": id}}
		}
		return move{tool: "provide_attachment"}
	})
	w.root = w.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Text: "<@" + fakeslack.BotUser + "> Please use these prices.", Files: []fakeslack.File{{Name: "prices.csv", MIME: "text/csv", Data: []byte(csv(rows))}}})
	m, _ := w.Slack.Message(rig.Channel, w.root)
	id = m.Files[0].ID
	w.Press(rig.Requester, w.Posted(w.root, "Show prices"), "Confirm plan")
	w.Posted(w.root, "published it")
	w.quiet(w.root)
	return id
}

func newPriced(t *testing.T, rows int) (*followed, string) {
	t.Helper()
	b := newBench(t)
	b.free = false
	b.exec("delete from conversations")
	b.hub.AddUser(2, "reviewer", nil)
	w := &followed{flow: flowOn(b, nil), app: b.hub.Project("group/app"), pipeline: 700}
	w.models("sonnet", "opus", "haiku")
	return w, w.withPrices(rows)
}

func TestACodingRunProcessesAWholeFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-46", "PLN-18")
	const rows = 16_000
	if n := len(csv(rows)); n < 200_000 {
		t.Fatalf("the file has only %d bytes", n)
	}
	w, id := newPriced(t, rows)
	sum := 0
	for i := range rows {
		sum += i % 90
	}
	head := w.headOf()
	if got := w.forge.git.In("group/app", "git show "+head+":price.go"); strings.TrimSpace(got) != fmt.Sprint(rows, " ", sum) {
		t.Errorf("the change holds %q", got)
	}
	if got := w.forge.git.In("group/app", "git diff --name-only main "+head); got != "price.go" {
		t.Errorf("the merge request changes %q", got)
	}
	for _, q := range w.requests() {
		if q.has("provide_attachment") != (q.model == "haiku") {
			t.Errorf("the tool is offered to %s: %v", q.model, q.has("provide_attachment"))
		}
		if strings.Contains(q.all(), "item 15999,") {
			t.Errorf("the rows went through %s", q.model)
		}
	}
	w.contains(w.newest().all(), id+"-prices.csv")
}

func TestACommentWhereAFileWasPlacedIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MEN-14", "MEN-15")
	w, id := newPriced(t, 10)
	w.says(w.publisher("Round prices"))
	w.has("failed", failing(21, "test"))
	w.look(time.Minute)
	w.quiet(w.root)
	if w.runs("repair") != 1 {
		t.Error("the pipeline is not repaired")
	}
	w.published(2)
	w.has("success")
	w.look(time.Minute)
	w.role(w.app, 30)
	asks := func(when string) {
		t.Helper()
		before := len(w.requests())
		thread, _ := w.comment("", "@lumi-bot please round up", nil)
		w.look(time.Minute)
		w.look(time.Minute)
		if got := w.answered(thread); got != unavailable {
			t.Errorf("%s the reply is %q", when, got)
		}
		if w.runs("comment") != 0 || len(w.requests()) != before {
			t.Errorf("%s the comment was worked on", when)
		}
	}
	asks("with the file")
	w.Slack.DeleteFile(id)
	w.exec("update provided_files set gone = true")
	asks("after the file was deleted")
}

func TestAFilePlacedBeforeTheWorkOnACommentBegins(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MEN-15")
	w := newAsked(t)
	hold, release := w.gate()
	var checks atomic.Int32
	w.hub.SetLost(func(c fakegitlab.Call, done bool) bool {
		if !done && strings.HasSuffix(c.Path, "/members/all/2") && checks.Add(1) == 2 {
			<-hold
		}
		return false
	})
	before := len(w.requests())
	thread, _ := w.comment("", "@lumi-bot please round up", nil)
	w.Must(w.pass())
	rig.Eventually(t, "the check when the work begins", func() bool { return checks.Load() == 2 })
	w.holds("placed", false)
	release()
	w.quiet(w.root)
	w.look(time.Minute)
	if got := w.answered(thread); got != unavailable || len(w.requests()) != before {
		t.Errorf("the reply is %q after %d requests to the model", got, len(w.requests())-before)
	}
}
