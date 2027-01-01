//go:build linux

package e2e

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/boxes"
	"lumi/e2e/fakegit"
	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/program"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

type object = map[string]any

func codes(r fakemodel.Request) *fakemodel.Reply {
	said := string(r.Messages[len(r.Messages)-1].Content)
	switch has := func(words string) bool { return strings.Contains(said, words) }; {
	case r.HasTool("report_review"):
		return fakemodel.Tool("report_review", object{"findings": []object{{"severity": "follow-up", "file": "app/price.txt", "line": 1, "reason": "The currency is missing."}}, "summary": "The price has cents."})
	case has("Published group/app"):
		_, link, _ := strings.Cut(said, "merge request ")
		link, _, _ = strings.Cut(link, " into")
		return fakemodel.Text("**Prices show cents now, see " + link + ".**\n**Works:** the price reads 1.50.\n**Not tested:** nothing.")
	case has("The check failed") && r.HasTool("write_file"):
		return fakemodel.Tool("write_file", object{"path": "app/price.txt", "content": "1.50\n"})
	case has("The check succeeded"):
		return fakemodel.Tool("publish", object{"title": "Show cents", "description": "Prices show cents."})
	case has("Wrote "), has("The user confirmed the plan"):
		return fakemodel.Tool("verify", object{"command": "grep -F 1.50 price.txt"})
	case has("cloned group/app"):
		return fakemodel.Tool("propose_plan", object{"plan": object{
			"goal": "Prices show cents.", "acceptance": object{"case": "The price reads 1.50", "fixture": "price.txt", "expected": "two decimals"},
			"changes": []object{{"file": "app/price.txt", "what": "The price has cents", "symbols": []object{}, "noSymbolsBecause": "it is a plain text file"}},
			"checks":  []object{{"cwd": "app", "command": "grep -F 1.50 price.txt"}}, "assumptions": []string{},
		}})
	case has("cents, please"):
		return fakemodel.Tool("clone_repository", object{"project": "group/app"})
	case has("Is that enough?"):
		return fakemodel.Text("Two decimals are what was asked for.")
	}
	return fakemodel.Text("I do not know how to go on from: " + said)
}

func TestASandboxNobodyStartedIsReplaced(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-35")
	w := world.New(t)
	git, gitlab := fakegit.New(t), fakegitlab.New()
	gitlab.Host(git)
	git.Project("group/app", map[string]string{"price.txt": "1.5\n"})
	gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"path_with_namespace": "group/app"}})
	w.Proxy.Handle(fakegitlab.Host, gitlab.Handler())
	if _, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password}); err != nil {
		t.Fatal(err)
	}
	sandboxes := boxes.New(t)
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"], w.Env["DOCKER_HOST"] = "sandbox", boxes.Network, sandboxes.Docker()
	channel, user := w.Channel("alerts")
	w.Model.SetScript(codes)
	var server atomic.Pointer[world.Process]
	var died atomic.Bool
	sandboxes.Dies = func() bool {
		if died.Swap(true) {
			return false
		}
		server.Load().Kill()
		return true
	}
	server.Store(w.Start())
	root := w.Say(channel, user, "", "cents, please")
	for end := time.Now().Add(patience.For(20 * time.Second)); server.Load().Running(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no sandbox was started")
		}
	}
	w.Start().Until("the plan, which needs a sandbox", func() bool {
		return slices.ContainsFunc(w.Slack.Thread(channel, root), func(m fakeslack.Message) bool { return m.FromApp() && len(m.Buttons()) == 2 })
	})
}

func TestASandboxThatIsNotShutInIsFound(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-40", "SBX-42")
	w := world.New(t)
	own, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	addresses, err := net.LookupHost(own)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	site := &httptest.Server{Listener: listener, Config: &http.Server{Handler: http.NotFoundHandler()}}
	site.Start()
	defer site.Close()
	inside := fmt.Sprintf("%s:%d", own, listener.Addr().(*net.TCPAddr).Port)
	proxy := world.Egress(t, map[string]string{"EGRESS_INTERNAL_HOSTS": inside})
	proxy.Until("the proxy", func() bool { return proxy.Address() != "" })
	tools := t.TempDir()
	if err := os.Chmod(filepath.Dir(tools), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, script := range map[string]string{
		"docker":  "echo \"$@\"\n[ \"$*\" = 'pull -q registry.example.com/group/image:1' ]\n",
		"timeout": "case \"$*\" in *127.0.0.1/2*) echo no more processes; exit 126; esac\nexec /usr/bin/timeout \"$@\"\n",
	} {
		if err := os.WriteFile(filepath.Join(tools, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	sandboxes := boxes.New(t)
	way := "http://" + proxy.Address()
	sandboxes.Env = []string{"HTTPS_PROXY=" + way, "HTTP_PROXY=" + way, "PATH=" + tools + ":" + os.Getenv("PATH")}
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"], w.Env["DOCKER_HOST"] = "sandbox", boxes.Network, sandboxes.Docker()
	at, err := url.Parse(w.Env["DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	metadata, reachable := "ok    no direct way to 169.254.169.254:80", 0
	if c, err := net.DialTimeout("tcp", "169.254.169.254:80", 5*time.Second); err == nil {
		c.Close()
		metadata, reachable = "FAIL  no direct way to 169.254.169.254:80: exit 0, it answers", 1
	}
	for _, c := range []struct {
		args   []string
		want   string
		failed int
	}{
		{[]string{"-allowed", inside, "-image", "registry.example.com/group/image:1", "127.0.0.1:1", "127.0.0.1:2"}, `ok    a sandbox starts
ok    ` + inside + ` answers through the proxy
ok    the proxy refuses a host on no list
ok    the image registry.example.com/group/image:1 can be pulled
FAIL  no lookup of ` + own + `: exit 0, ` + addresses[0] + ` ` + own + `
FAIL  no direct way to ` + inside + `: exit 0, it answers
` + metadata + `
FAIL  no direct way to ` + at.Host + `: exit 0, it answers
ok    no direct way to 127.0.0.1:1
FAIL  no direct way to 127.0.0.1:2: exit 126, no more processes
`, 4 + reachable},
		{[]string{"-allowed", "other.example.com:80", "-image", "registry.example.com/group/other:1", "nowhere.invalid:1"}, `ok    a sandbox starts
FAIL  other.example.com:80 answers through the proxy: exit 56, curl: (56) CONNECT tunnel failed, response 403 the proxy says 403
ok    the proxy refuses a host on no list
FAIL  the image registry.example.com/group/other:1 can be pulled: exit 1, pull -q registry.example.com/group/other:1
ok    no lookup of other.example.com
`, 5 + reachable},
	} {
		got := w.Run("", append([]string{"sandbox-check"}, c.args...)...)
		if got.Code != 1 || !strings.HasPrefix(got.Out, c.want) || !strings.Contains(got.Err, fmt.Sprintf("the sandboxes are not as they must be; checks that failed: %d", c.failed)) {
			t.Errorf("sandbox-check %v ends with %d, %s and says\n%s\nwant\n%s", c.args, got.Code, got.Err, got.Out, c.want)
		}
	}
	if left, _ := sandboxes.List(t.Context()); len(left) > 0 {
		t.Errorf("the check leaves %v", left)
	}
	if got := w.Run("", "sandbox-check"); got.Code != 1 || !strings.Contains(got.Err, "-allowed names no host") {
		t.Errorf("without a host the check says %+v", got)
	}
}

type factory struct {
	*world.World
	git           *fakegit.Server
	gitlab        *fakegitlab.GitLab
	app           *fakegitlab.Project
	channel, user string
	server        atomic.Pointer[world.Process]
}

func newFactory(t *testing.T) *factory {
	t.Helper()
	f := &factory{World: world.New(t), git: fakegit.New(t), gitlab: fakegitlab.New()}
	f.gitlab.Host(f.git)
	f.git.Project("group/app", map[string]string{"price.txt": "1.5\n"})
	f.app = f.gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"path_with_namespace": "group/app"}})
	f.Proxy.Handle(fakegitlab.Host, f.gitlab.Handler())
	if _, err := rig.Connect(t.Context(), f.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password}); err != nil {
		t.Fatal(err)
	}
	f.Env["SANDBOX_IMAGE"], f.Env["SANDBOX_NETWORK"], f.Env["DOCKER_HOST"], f.Env["TMPDIR"] = "sandbox", boxes.Network, boxes.Of(t, program.Build(t)).Docker(), t.TempDir()
	f.channel, f.user = f.Channel("alerts")
	f.Model.SetScript(codes)
	f.again()
	return f
}

func (f *factory) launch() *world.Process {
	p := f.Launch()
	f.server.Store(p)
	return p
}

func (f *factory) again() *world.Process {
	p := f.launch()
	p.Until("the Slack connection", func() bool { return f.Slack.Connected() })
	return p
}

func (f *factory) confirmed() (root string) {
	f.T.Helper()
	root = f.Say(f.channel, f.user, "", "cents, please")
	var plan fakeslack.Message
	f.server.Load().Until("the plan", func() bool {
		for _, m := range f.Slack.Thread(f.channel, root) {
			if m.FromApp() && len(m.Buttons()) == 2 {
				plan = m
			}
		}
		return plan.TS != ""
	})
	f.Slack.Click(f.user, f.channel, plan.TS, plan.Buttons()[0])
	return root
}

func (f *factory) pressesReady(once string) {
	f.T.Helper()
	pressed, seen := false, len(f.Slack.Ephemerals(f.user))
	f.server.Load().Until("a press of Ready for review that counts", func() bool {
		notes := f.Slack.Ephemerals(f.user)
		if len(notes) > seen {
			if strings.Contains(notes[len(notes)-1].Text, "Marking it as ready.") {
				return true
			}
			pressed, seen = false, len(notes)
		}
		for _, m := range f.Slack.Channel(f.channel) {
			for _, b := range m.Buttons() {
				if !pressed && m.FromApp() && !m.Deleted && b.Text == "Ready for review" && strings.Contains(m.Plain(), once) {
					f.Slack.Click(f.user, f.channel, m.TS, b)
					pressed = true
				}
			}
		}
		return false
	})
}

func (f *factory) request() fakegitlab.Object {
	f.T.Helper()
	all := f.gitlab.Requests(f.app)
	if len(all) != 1 {
		f.T.Fatalf("%d merge requests, want one", len(all))
	}
	return all[0]
}

func TestAChangeSurvivesTheServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-21", "REV-16", "REV-19")
	t.Run("the push", func(t *testing.T) {
		t.Parallel()
		survives(t, "before the push", "after the push")
	})
	t.Run("the merge request", func(t *testing.T) {
		t.Parallel()
		survives(t, "after the merge request was opened")
	})
}

func survives(t *testing.T, moments ...string) {
	t.Helper()
	f := newFactory(t)
	died := make(chan string, len(moments))
	var past sync.Map
	dies := func(moment string) bool {
		if !slices.Contains(moments, moment) {
			return false
		}
		if _, again := past.LoadOrStore(moment, true); again {
			return false
		}
		f.server.Load().Kill()
		died <- moment
		return true
	}
	f.git.SetLost(func(pushed bool) bool {
		if !pushed {
			return dies("before the push")
		}
		return dies("after the push")
	})
	f.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		return done && c.Method == "POST" && dies("after the merge request was opened")
	})
	root := f.confirmed()
	for _, want := range moments {
		select {
		case got := <-died:
			if got != want {
				t.Fatalf("the server died %s, want %s", got, want)
			}
		case <-time.After(patience.For(time.Minute)):
			t.Fatalf("the server did not die %s", want)
		}
		f.launch()
	}
	answer := f.Await(f.channel, root, 1)[0].Plain()
	if !strings.Contains(answer, "Prices show cents now, see !1 (https://gitlab.example.com/group/app/-/merge_requests/1).") {
		t.Errorf("the answer is %s", answer)
	}
	m := f.request()
	if got := f.git.In("group/app", "git for-each-ref --format='%(refname)' | wc -l; git log --format=%s main.."+m["source_branch"].(string)); got != "2\nShow cents" {
		t.Errorf("the project has %s", got)
	}
	if text := m["description"].(string); !strings.Contains(text, "| `grep -F 1.50 price.txt` | passed | failed |") || !strings.Contains(text, "- **follow-up** `app/price.txt:1`: The currency is missing.") {
		t.Errorf("the merge request says %s", text)
	}
	reviews := 0
	for _, r := range f.Model.Requests() {
		if r.HasTool("report_review") {
			reviews++
		}
	}
	if reviews != 1 {
		t.Errorf("the change was reviewed %d times", reviews)
	}
}

func TestAMergeRequestIsFollowedAcrossRestarts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-1", "WCH-11", "MEN-1", "MEN-16")
	f := newFactory(t)
	root := f.confirmed()
	f.Await(f.channel, root, 1)
	f.server.Load().Stop()
	f.gitlab.AddUser(2, "reviewer", nil)
	f.gitlab.SetMember(f.app, 2, fakegitlab.Object{"access_level": 30})
	f.gitlab.SetPipeline(f.app, 1, fakegitlab.Object{"id": 1, "status": "success"})
	discussion, _ := f.gitlab.Say(f.app, 1, 2, "", "@lumi-bot Is that enough?", nil)
	p := f.again()
	p.Until("an answer to the comment", func() bool { return strings.Contains(p.Log(), "answer kept for GitLab") })
	f.pressesReady("pipeline passed")
	died := make(chan struct{}, 1)
	f.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		if c.Method != "POST" || !strings.HasSuffix(c.Path, "/notes") || !done {
			return false
		}
		f.server.Load().Kill()
		died <- struct{}{}
		return true
	})
	p.Stop()
	f.launch()
	select {
	case <-died:
	case <-time.After(patience.For(time.Minute)):
		t.Fatal("the comment got no reply")
	}
	f.gitlab.SetLost(nil)
	p = f.again()
	p.Until("the end of the comment", func() bool { return strings.Contains(p.Log(), "a GitLab comment is answered") })
	notes := f.gitlab.Discussion(f.app, 1, discussion)
	if len(notes) != 2 || !strings.Contains(notes[1]["body"].(string), "Two decimals are what was asked for.") {
		t.Errorf("the discussion has %v", notes)
	}
	p.Until("the new state", func() bool {
		return strings.Contains(f.Answers(f.channel, root)[0].Plain(), "Marked as ready by <@"+f.user+">")
	})
	if f.request()["draft"] != false {
		t.Error("the merge request is still a draft")
	}
	var statuses []string
	for _, m := range f.Slack.Thread(f.channel, root) {
		if m.FromApp() && !m.Deleted && strings.Contains(m.Plain(), "Merge request <https://gitlab.example.com/group/app/-/merge_requests/1|group/app!1>: ready for review") {
			statuses = append(statuses, m.Plain())
		}
	}
	if len(statuses) != 1 {
		t.Errorf("the thread shows %q", statuses)
	}
	if n := len(f.Answers(f.channel, root)); n != 1 {
		t.Errorf("%d answers in the thread, want one", n)
	}
}
