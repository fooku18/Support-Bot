package e2e

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/e2e/world"
	"lumi/internal/coding"
	"lumi/internal/spec"
)

func TestTheServerTidiesItsSandboxes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-1", "SBX-23", "RUN-16")
	w := world.New(t)
	installation, err := coding.Installation(t.Context(), w.DB)
	if err != nil {
		t.Fatal(err)
	}
	asked := make(chan string, 100)
	host := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && strings.Contains(r.FormValue("filters"), installation) {
			fmt.Fprintf(rw, `[{"Names":["/lumi-%s-left"]}]`, installation)
			return
		}
		asked <- r.Method + " " + r.URL.Path
	}))
	t.Cleanup(host.Close)
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"] = "registry.example.com/sandbox:1", "sandboxes"
	w.Env["DOCKER_HOST"] = strings.Replace(host.URL, "http", "tcp", 1)
	channel, user := w.Channel("tidy")
	w.Start()
	select {
	case got := <-asked:
		if want := "DELETE /v1.44/containers/lumi-" + installation + "-left"; got != want {
			t.Errorf("the server asks Docker for %s, want %s", got, want)
		}
	case <-time.After(patience.For(20 * time.Second)):
		t.Error("the sandbox nobody knows stays")
	}
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY no work on code"), 1)
	for _, r := range w.Model.Requests() {
		if r.HasTool("clone_repository") || r.HasTool("exec") || !r.HasTool("search_tools") {
			t.Errorf("a run that is no coding run gets %v", r.Tools)
		}
		if system := r.SystemText(); !strings.Contains(system, "at most 150 steps and 3600 seconds") {
			t.Errorf("a run that only answers where a sandbox is configured reads %s", system)
		}
	}
}
