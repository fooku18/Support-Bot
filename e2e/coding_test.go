//go:build linux

package e2e

import (
	"slices"
	"strings"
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

func codes(r fakemodel.Request) *fakemodel.Reply {
	type object = map[string]any
	said := string(r.Messages[len(r.Messages)-1].Content)
	switch has := func(words string) bool { return strings.Contains(said, words) }; {
	case has("Published group/app"):
		_, link, _ := strings.Cut(said, "merge request ")
		link, _, _ = strings.Cut(link, " into")
		return fakemodel.Text("Prices show cents now, see " + link + ".")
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

func TestAChangeSurvivesTheServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-21")
	w := world.New(t)
	git, gitlab := fakegit.New(t), fakegitlab.New()
	gitlab.Host(git)
	git.Project("group/app", map[string]string{"price.txt": "1.5\n"})
	app := gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"path_with_namespace": "group/app"}})
	w.Proxy.Handle(fakegitlab.Host, gitlab.Handler())
	if _, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password}); err != nil {
		t.Fatal(err)
	}
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"], w.Env["DOCKER_HOST"] = "sandbox", boxes.Network, boxes.Of(t, program.Build(t)).Docker()
	channel, user := w.Channel("alerts")
	w.Model.SetScript(codes)
	var server atomic.Pointer[world.Process]
	server.Store(w.Start())
	died := make(chan string, 3)
	dies := func(moment string) bool {
		server.Load().Kill()
		died <- moment
		return true
	}
	var pushes atomic.Int32
	git.SetLost(func(pushed bool) bool {
		if !pushed {
			return pushes.Add(1) == 1 && dies("before the push")
		}
		return dies("after the push")
	})
	gitlab.SetLost(func(c fakegitlab.Call, done bool) bool {
		return done && c.Method == "POST" && dies("after the merge request was opened")
	})
	root := w.Say(channel, user, "", "cents, please")
	var plan fakeslack.Message
	server.Load().Until("the plan", func() bool {
		for _, m := range w.Slack.Thread(channel, root) {
			if m.FromApp() && len(m.Buttons()) == 2 {
				plan = m
			}
		}
		return plan.TS != ""
	})
	w.Slack.Click(user, channel, plan.TS, plan.Buttons()[0])
	for _, want := range []string{"before the push", "after the push", "after the merge request was opened"} {
		select {
		case got := <-died:
			if got != want {
				t.Fatalf("the server died %s, want %s", got, want)
			}
		case <-time.After(patience.For(time.Minute)):
			t.Fatalf("the server did not die %s", want)
		}
		server.Store(w.Start())
	}
	answer := w.Await(channel, root, 1)[0].Plain()
	if !strings.Contains(answer, "Prices show cents now, see !1 (https://gitlab.example.com/group/app/-/merge_requests/1).") {
		t.Errorf("the answer is %s", answer)
	}
	all := gitlab.Requests(app)
	if len(all) != 1 {
		t.Fatalf("%d merge requests, want one", len(all))
	}
	if got := git.In("group/app", "git for-each-ref --format='%(refname)' | wc -l; git log --format=%s main.."+all[0]["source_branch"].(string)); got != "2\nShow cents" {
		t.Errorf("the project has %s", got)
	}
	if text := all[0]["description"].(string); !strings.Contains(text, "| `grep -F 1.50 price.txt` | passed | failed |") {
		t.Errorf("the merge request says %s", text)
	}
}
