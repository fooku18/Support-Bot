//go:build linux

package coding_test

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"lumi/e2e/boxes"
	"lumi/e2e/fakekube"
	"lumi/internal/coding/box"
	"lumi/internal/coding/box/kubernetes"
	"lumi/internal/sandbox"
	"lumi/internal/spec"
)

const podTemplate = `apiVersion: v1
kind: Pod
spec:
  runtimeClassName: gvisor
  containers: [{name: sandbox, volumeMounts: [{name: workspace, mountPath: /workspace}]}]
  volumes: [{name: workspace, emptyDir: {}}]
`

func TestAThreadWorksInAPod(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-32")
	template, err := kubernetes.Parse([]byte(podTemplate))
	if err != nil {
		t.Fatal(err)
	}
	cluster, nodes := fakekube.New(t), boxes.New(t)
	started := 0
	cluster.Start = func(pod fakekube.Object) string {
		started++
		ip := fmt.Sprintf("127.0.1.%d", started)
		name := pod["metadata"].(fakekube.Object)["name"].(string)
		nodes.Env = []string{fmt.Sprintf("SANDBOX_LISTEN=%s:%d", ip, sandbox.Port)}
		if err := nodes.Create(context.Background(), box.Spec{Name: name, Key: "key of " + name}); err != nil {
			t.Error(err)
		}
		return ip
	}
	cluster.Stop = func(name string) { nodes.Delete(context.Background(), name) }
	r, err := kubernetes.New(cluster.Env, cluster.Account, "here", "registry.example.com/sandbox:1", "", template)
	if err != nil {
		t.Fatal(err)
	}
	b := benchOn(t, r)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	b.sh("echo two > a.txt")
	b.end()
	first := b.name()
	cluster.Rotate("second")
	b.Must(r.Delete(t.Context(), first))
	b.again()
	if got := b.sh("cat a.txt"); !strings.Contains(got, "two\n") || !strings.Contains(got, "its pod does not exist") {
		t.Errorf("after its pod is gone the thread reads %q", got)
	}
	if names, err := r.List(t.Context()); err != nil || len(names) != 1 || names[0] == first {
		t.Errorf("the pods are %q, %v", names, err)
	}
}
