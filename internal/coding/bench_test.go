//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/boxes"
	"lumi/e2e/fakegit"
	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/coding"
	"lumi/internal/coding/box"
	"lumi/internal/coding/depot"
	"lumi/internal/coding/publish"
	"lumi/internal/effect"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type forge struct {
	git  *fakegit.Server
	mu   sync.Mutex
	ids  map[string]string
	shut map[string]error
}

func (f *forge) find(_ context.Context, _ coding.Caller, project string) (coding.Repository, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for path, id := range f.ids {
		if project == path || project == id {
			return coding.Repository{ID: id, Project: path, URL: f.git.Address(path), Branch: "main", Login: func(context.Context) (string, string, error) {
				return fakegit.User, fakegit.Password, nil
			}, Lacks: func(context.Context) string { return "" }}, f.shut[path]
		}
	}
	return coding.Repository{}, coding.ErrUnreadable
}

func (f *forge) close(path string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.shut[path] = err
}

type bench struct {
	*rig.Rig
	forge  *forge
	hub    *fakegitlab.GitLab
	web    *http.Client
	boxes  *boxes.Processes
	hosts  box.Runtime
	depot  *depot.Depot
	shut   bool
	free   bool
	unfit  string
	board  *progress.Board
	lines  *said
	most   int
	svc    *coding.Service
	stop   context.CancelFunc
	thread access.Subject
	run    run.Run
	calls  int
	left   time.Duration
	second *reader
}

func newBench(t *testing.T) *bench {
	t.Helper()
	processes := boxes.New(t)
	b := benchOn(t, processes)
	b.boxes = processes
	return b
}

func benchOn(t *testing.T, hosts box.Runtime) *bench {
	t.Helper()
	b := &bench{Rig: rig.New(t), hosts: hosts, depot: &depot.Depot{Dir: t.TempDir()}, free: true, lines: &said{}, most: 5, left: time.Hour, second: &reader{}}
	b.forge = &forge{git: fakegit.New(t), ids: map[string]string{}, shut: map[string]error{}}
	b.start()
	t.Cleanup(func() { b.stop(); b.svc.Wait() })
	b.request()
	return b
}

func (b *bench) start() {
	if b.stop != nil {
		b.stop()
		b.svc.Wait()
	}
	ctx, stop := context.WithCancel(context.Background())
	b.stop = stop
	config := coding.Config{
		Publisher: &publish.Publisher{GitLab: &publish.GitLab{Settings: b.Settings, Web: b.web, Address: func(_, path string) string { return b.forge.git.Address(path) }}, DB: b.DB, Effects: effect.New(b.DB), Log: b.Log, Sleep: soon},
		DB:        b.DB, Runtime: b.hosts, Depot: b.depot, Find: b.forge.find, Most: b.most, HTTP: http.DefaultClient, Log: b.Log, Now: b.Clock.Now, Key: func(name string) string { return "key of " + name },
		Reach:     func(context.Context, coding.Caller) (bool, error) { return !b.shut, nil },
		ReadsOnly: func(context.Context, coding.Caller) bool { return false },
		Unfit:     func(context.Context, coding.Caller, string) (string, error) { return b.unfit, nil },
		Models:    models(b, b.second),
		Pin: func(ctx context.Context, run string, steps []progress.Step) error {
			if b.board == nil {
				return nil
			}
			return b.board.Pin(ctx, run, steps)
		},
		Meanwhile: func(run, line string) func() {
			fmt.Fprintf(b.lines, "%s: %s", run, line)
			return func() { fmt.Fprint(b.lines, " over") }
		},
		Sleep: soon,
	}
	if b.hub != nil {
		config.Find, config.Reach, config.ReadsOnly, config.Unfit = config.Publisher.Find, config.Publisher.Reach, config.Publisher.ReadsOnly, config.Publisher.Unfit
	}
	b.svc = coding.New(ctx, config)
}

func models(b *bench, provider llm.Provider) *llm.Catalog {
	all, err := llm.NewCatalog(`[{"key":"sonnet","route":"fake","model":"m","webSearch":true},{"key":"opus","route":"fake","model":"m"},{"key":"haiku","route":"fake","model":"m"}]`, "sonnet",
		map[string]llm.Provider{"fake": provider}, func(llm.Model, int, *llm.Failure, time.Duration) {})
	b.Must(err)
	return all
}

type reading struct {
	model string
	llm.Request
}

type reader struct {
	mu   sync.Mutex
	seen []reading
	do   func(ctx context.Context, asked llm.Request, step int) (llm.Reply, error)
}

func (r *reader) Send(ctx context.Context, m llm.Model, asked llm.Request) (llm.Reply, error) {
	r.mu.Lock()
	r.seen = append(r.seen, reading{m.Key, asked})
	do := r.do
	r.mu.Unlock()
	if do == nil {
		return reports(object{"findings": []object{}, "summary": ""}), nil
	}
	return do(ctx, asked, (len(asked.Messages)+1)/2)
}

func (r *reader) does(do func(ctx context.Context, asked llm.Request, step int) (llm.Reply, error)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.do = do
}

func (r *reader) finds(findings ...object) {
	r.does(func(context.Context, llm.Request, int) (llm.Reply, error) {
		return reports(object{"findings": findings, "summary": "Prices are rounded."}), nil
	})
}

func (r *reader) all() []reading {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.seen)
}

func calls(name string, in object) llm.Reply {
	raw, err := json.Marshal(in)
	if err != nil {
		panic(err)
	}
	return llm.Reply{Blocks: []llm.Block{{Kind: llm.Call, ID: "toolu", Name: name, Input: raw}}, Stop: llm.StopCalls}
}

func reports(in object) llm.Reply { return calls("report_review", in) }

func soon(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(min(d, 50*time.Millisecond)):
	}
}

func (b *bench) join() {
	b.T.Helper()
	b.hub = fakegitlab.New()
	b.hub.Host(b.forge.git)
	server := httptest.NewTLSServer(b.hub.Handler())
	b.T.Cleanup(server.Close)
	b.web = server.Client()
	made, err := rig.Connect(context.Background(), b.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password})
	b.Must(err)
	b.connect(made.ID)
	b.start()
}

func (b *bench) connect(id string) {
	b.T.Helper()
	_, err := b.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{gitlabtool.Kind.Name: id})
	b.Must(err)
}

func (b *bench) project(path string, files map[string]string) (commit string) {
	number := 100 + len(b.forge.ids)
	b.forge.ids[path] = strconv.Itoa(number)
	if b.hub != nil {
		b.forge.ids[path] = fmt.Sprintf("%s:%d", fakegitlab.Host, number)
		b.hub.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": number, "path_with_namespace": path}})
	}
	b.planAll()
	return b.forge.git.Project(path, files)
}

func (b *bench) request() {
	b.T.Helper()
	b.thread = b.Ask(rig.Requester, "", "change the code")
	b.again()
	if b.free {
		b.exec("with p as (insert into plans (conversation_id, run_id, call_id, plan, checked, request, confirmed_at) values ($1, $2, 'planned', '{}', '{}', '', now())) insert into questions (run_id, call_id, question, answer) values ($2, 'planned', '{}', '{}')",
			b.run.ConversationID, b.run.ID)
		b.planAll()
	}
}

func (b *bench) planAll() {
	b.T.Helper()
	for _, id := range b.forge.ids {
		b.exec("insert into planned_projects (plan_id, project_id, checkout, branch, published) select id, $1, '', 'main', true from plans where call_id = 'planned' on conflict do nothing", id)
	}
}

func (b *bench) again() {
	b.T.Helper()
	b.calls++
	b.thread.Source = b.Slack.Send(draft(b.thread.Thread, "go on"))
	b.Must(b.DB.Tx(b.T.Context(), func(tx pgx.Tx) error {
		conversation, _, err := run.Accept(b.T.Context(), tx, run.Start{Subject: b.thread, EventKey: b.thread.Source, Text: "change the code"})
		if err != nil {
			return err
		}
		b.run = run.Run{ConversationID: conversation, TeamID: b.thread.Team, ChannelID: b.thread.Channel, UserID: b.thread.User, ThreadTS: b.thread.Thread, SourceTS: b.thread.Source}
		return tx.QueryRow(b.T.Context(), "update runs set state = 'working' where event_key = $1 returning id", b.thread.Source).Scan(&b.run.ID)
	}))
}

func (b *bench) end() {
	b.T.Helper()
	b.over()
	b.svc.Ended(b.T.Context(), b.run)
	b.svc.Wait()
}

func (b *bench) over() {
	b.T.Helper()
	b.exec("update runs set state = 'done', outcome = 'answer' where id = $1", b.run.ID)
}

func (b *bench) exec(sql string, args ...any) {
	b.T.Helper()
	_, err := b.DB.Exec(context.Background(), sql, args...)
	b.Must(err)
}

type object map[string]any

func (b *bench) try(ctx context.Context, key, name string, in object) (tool.Result, error) {
	b.T.Helper()
	offered, err := b.svc.Offer(ctx, b.run, settings.Channel{})
	if err != nil {
		return tool.Result{}, err
	}
	raw, err := json.Marshal(in)
	b.Must(err)
	d := &tool.Dispatcher{Guard: b.Guard, Effects: effect.New(b.DB), Latch: run.Latch(b.DB), Log: b.Log}
	return d.Call(ctx, offered.Tools, name, tool.Request{Subject: b.thread, Run: b.run.ID, Conversation: b.run.ConversationID, Call: key, Input: raw, Left: b.left})
}

func (b *bench) key() string {
	b.calls++
	return strconv.Itoa(b.calls) + ":toolu"
}

func (b *bench) result(name string, in object) tool.Result {
	b.T.Helper()
	out, err := b.try(b.T.Context(), b.key(), name, in)
	b.Must(err)
	return out
}

func (b *bench) use(name string, in object) string {
	b.T.Helper()
	out := b.result(name, in)
	if out.Error {
		b.T.Fatalf("%s %v: %s", name, in, out.Text)
	}
	return out.Text
}

func (b *bench) refused(name string, in object, words string) {
	b.T.Helper()
	if out := b.result(name, in); !out.Error || !strings.Contains(out.Text, words) {
		b.T.Errorf("%s %v gives %+v, want a refusal with %q", name, in, out, words)
	}
}

func (b *bench) contains(text string, words ...string) {
	b.T.Helper()
	for _, w := range words {
		if !strings.Contains(text, w) {
			b.T.Errorf("%q\nlacks %q", text, w)
		}
	}
}

func (b *bench) sh(command string) string {
	b.T.Helper()
	return b.use("exec", object{"command": command})
}

func (b *bench) box() *boxes.Process {
	b.T.Helper()
	var name string
	b.Must(b.DB.QueryRow(context.Background(), "select name from sandboxes where conversation_id = $1", b.run.ConversationID).Scan(&name))
	return b.boxes.Get(name)
}

func (b *bench) file(p string) string {
	b.T.Helper()
	raw, err := os.ReadFile(filepath.Join(b.box().Root, p))
	b.Must(err)
	return string(raw)
}

var channel settings.Channel

func spare(name string) box.Spec { return box.Spec{Name: name, Key: "another key"} }
