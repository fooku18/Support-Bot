package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestAQuestionIsAnsweredFromGitLab(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-22")
	w := world.New(t)
	gitlab := fakegitlab.New()
	gitlab.Add(&fakegitlab.Project{
		Data: fakegitlab.Object{"path_with_namespace": "group/project"},
		Logs: map[int]string{711: "\x1b[31mtest failed\x1b[0m: login with " + fakegitlab.Token + "\n"},
	})
	w.Proxy.Handle(fakegitlab.Host, gitlab.Handler())
	if _, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegitlab.Token}); err != nil {
		t.Fatal(err)
	}
	channel, user := w.Channel("alerts")
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		switch {
		case !r.HasTool("get_job_trace"):
			if len(r.Messages) > 1 {
				return fakemodel.Text("no such tool")
			}
			return fakemodel.Tool("search_tools", map[string]string{"query": "get_job_trace"})
		case len(r.Messages) == 3:
			return fakemodel.Tool("get_job_trace", map[string]any{"project": "group/project", "job_id": 711})
		}
		_, result, _ := strings.Cut(string(r.Messages[len(r.Messages)-1].Content), "--- log ---\\n")
		log, _, _ := strings.Cut(result, "\\n")
		return fakemodel.Text("The log says: " + log)
	})
	w.Start()
	root := w.Say(channel, user, "", "why did job 711 fail?")
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "The log says: test failed: login with [redacted]") {
		t.Fatalf("answer: %s", text)
	}
}
