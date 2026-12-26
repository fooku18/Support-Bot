package kubernetes_test

import (
	"encoding/json"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakekube"
	"lumi/internal/coding/box"
	"lumi/internal/coding/box/kubernetes"
	"lumi/internal/spec"
)

const template = `apiVersion: v1
kind: Pod
metadata:
  generateName: x-
  labels: {team: platform}
spec:
  runtimeClassName: gvisor
  containers:
    - name: sandbox
      image: placeholder
      env: [{name: HTTPS_PROXY, value: "http://egress:3128"}]
      resources: {limits: {memory: 8Gi}}
      volumeMounts: [{name: workspace, mountPath: /workspace}]
  volumes:
    - name: workspace
      ephemeral: {volumeClaimTemplate: {spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 50Gi}}}}}
---
apiVersion: v1
kind: PersistentVolumeClaim
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 20Gi}}}
`

func open(t *testing.T, text string) (*fakekube.Cluster, *kubernetes.Runtime) {
	t.Helper()
	parsed, err := kubernetes.Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	c := fakekube.New(t)
	r, err := kubernetes.New(c.Env, c.Account, "here", "registry.example.com/sandbox:1", "", parsed)
	if err != nil {
		t.Fatal(err)
	}
	return c, r
}

func TestASandboxIsAPodFromTheTemplate(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-32")
	c, r := open(t, template)
	one := box.Spec{Name: "lumi-here-a", Key: "key", Cache: "lumi-cache-a"}
	for range 2 {
		if err := r.Create(t.Context(), one); err != nil {
			t.Fatal(err)
		}
		c.Rotate("second")
	}
	got, _ := json.Marshal(c.Object("pods", "lumi-here-a"))
	want := `{"apiVersion":"v1","kind":"Pod","metadata":{"labels":{"support-agent/sandbox":"true","support-agent/sandbox-owner":"here","team":"platform"},"name":"lumi-here-a","namespace":"sandboxes"},` +
		`"spec":{"automountServiceAccountToken":false,"containers":[{"env":[{"name":"SANDBOX_KEY_SHA256","value":"` + one.KeyHash() + `"},{"name":"HTTPS_PROXY","value":"http://egress:3128"}],"image":"registry.example.com/sandbox:1","name":"sandbox",` +
		`"resources":{"limits":{"memory":"8Gi"}},"volumeMounts":[{"mountPath":"/workspace","name":"workspace"},{"mountPath":"/cache","name":"cache"}]}],"enableServiceLinks":false,"restartPolicy":"Never","runtimeClassName":"gvisor",` +
		`"volumes":[{"ephemeral":{"volumeClaimTemplate":{"spec":{"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"50Gi"}}}}},"name":"workspace"},{"name":"cache","persistentVolumeClaim":{"claimName":"lumi-cache-a"}}]},"status":{"phase":"Pending"}}`
	if string(got) != want {
		t.Errorf("the pod is\n%s\nwant\n%s", got, want)
	}
	if c.Object("persistentvolumeclaims", "lumi-cache-a") == nil {
		t.Error("the cache has no volume")
	}
	c.Put("pods", fakekube.Object{"metadata": fakekube.Object{"name": "foreign", "labels": fakekube.Object{"support-agent/sandbox": "true", "support-agent/sandbox-owner": "there"}}})
	c.Put("pods", fakekube.Object{"metadata": fakekube.Object{"name": "ending", "deletionTimestamp": "2026-12-22T10:00:00Z", "labels": fakekube.Object{"support-agent/sandbox-owner": "here"}}})
	if found, err := r.Look(t.Context(), "ending"); err != nil || found != (box.Found{Reason: "its pod is being deleted"}) {
		t.Errorf("a pod that ends is %+v, %v", found, err)
	}
	if names, err := r.List(t.Context()); err != nil || !slices.Equal(names, []string{"lumi-here-a"}) {
		t.Errorf("the sandboxes are %q, %v", names, err)
	}
	for range 2 {
		if err := r.Delete(t.Context(), "lumi-here-a"); err != nil {
			t.Error(err)
		}
		if err := r.DropCache(t.Context(), "lumi-cache-a"); err != nil {
			t.Error(err)
		}
	}
	if found, err := r.Look(t.Context(), "lumi-here-a"); err != nil || found.State != box.Gone {
		t.Errorf("a deleted pod is %+v, %v", found, err)
	}
	c.Refuse = func(string, string) (int, string) { return http.StatusForbidden, "exceeded quota: sandboxes" }
	if err := r.Create(t.Context(), one); err == nil || !strings.Contains(err.Error(), "exceeded quota") {
		t.Errorf("a refusal reads %v", err)
	}
	if _, err := r.Look(t.Context(), one.Name); err == nil {
		t.Error("a pod whose state nobody knows counts as gone")
	}
}

func TestSandboxesMayHaveANamespaceOfTheirOwn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-32")
	c, r := open(t, strings.Replace(template, "  generateName: x-", "  namespace: apart", 1))
	if err := r.Create(t.Context(), box.Spec{Name: "a", Key: "key"}); err == nil || !strings.Contains(err.Error(), "/namespaces/apart/pods") || c.Object("pods", "a") != nil {
		t.Errorf("the pod goes elsewhere: %v", err)
	}
}

func TestWhatThePodSaysAboutItself(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-32", "SBX-33")
	c, r := open(t, template)
	if err := r.Create(t.Context(), box.Spec{Name: "a", Key: "key"}); err != nil {
		t.Fatal(err)
	}
	for status, want := range map[string]box.Found{
		`{"phase":"Running","podIP":"10.0.0.7","containerStatuses":[{"name":"sandbox","state":{"running":{}}}]}`: {State: box.Running, Address: "http://10.0.0.7:17080"},
		`{"phase":"Running","podIP":"fd00::7"}`: {State: box.Running, Address: "http://[fd00::7]:17080"},
		`{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","message":"0/3 nodes are available: 3 Insufficient memory."}]}`:                                                                                                       {State: box.Starting, Reason: "its pod waits: 0/3 nodes are available: 3 Insufficient memory."},
		`{"phase":"Pending","conditions":[{"type":"Ready","status":"False","message":"containers with unready status"}],"containerStatuses":[{"name":"sandbox","state":{"waiting":{"reason":"ImagePullBackOff","message":"Back-off pulling image"}}}]}`: {State: box.Starting, Reason: "its container waits: ImagePullBackOff: Back-off pulling image"},
		`{"phase":"Failed","reason":"Evicted","message":"The node was low on resource: ephemeral-storage."}`:                                                                                                                                            {Reason: "its pod ended: Evicted: The node was low on resource: ephemeral-storage."},
		`{"phase":"Failed","containerStatuses":[{"name":"sandbox","state":{"terminated":{"reason":"OOMKilled","exitCode":137}}}]}`:                                                                                                                      {Reason: "it ran out of memory"},
		`{"phase":"Running","containerStatuses":[{"name":"mesh","state":{"running":{}}},{"name":"sandbox","state":{"terminated":{"reason":"Error","exitCode":2}}}]}`:                                                                                    {Reason: "its container ended with exit code 2: Error"},
		`{}`: {State: box.Starting, Reason: "its pod is not scheduled"},
	} {
		var given fakekube.Object
		if err := json.Unmarshal([]byte(status), &given); err != nil {
			t.Fatal(err)
		}
		c.SetStatus("a", given)
		if got, err := r.Look(t.Context(), "a"); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s\ngives %+v, %v\nwant  %+v", status, got, err, want)
		}
	}
}

func TestATemplateThatOpensTheHostIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-32")
	for name, c := range map[string]struct{ old, new, reason string }{
		"network":       {"runtimeClassName: gvisor", "runtimeClassName: gvisor\n  hostNetwork: true", "hostNetwork"},
		"processes":     {"runtimeClassName: gvisor", "runtimeClassName: gvisor\n  hostPID: true", "hostPID"},
		"runtime":       {"runtimeClassName: gvisor", "terminationGracePeriodSeconds: 5", "needs a runtimeClassName"},
		"token":         {"runtimeClassName: gvisor", "runtimeClassName: gvisor\n  automountServiceAccountToken: true", "service account token"},
		"privileged":    {"image: placeholder", "securityContext: {privileged: true}", "must not be privileged"},
		"init":          {"  containers:", "  initContainers: [{name: init, securityContext: {privileged: true}}]\n  containers:", "must not be privileged"},
		"container":     {"- name: sandbox", "- name: box", "needs a container named sandbox"},
		"host path":     {"  volumes:", "  volumes:\n    - {name: docker, hostPath: {path: /var/run/docker.sock}}", "must not be a path of the host"},
		"projection":    {"  volumes:", "  volumes:\n    - {name: t, projected: {sources: [{serviceAccountToken: {path: token}}]}}", "must not hold a service account token"},
		"shared volume": {"ephemeral: {volumeClaimTemplate: {spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 50Gi}}}}}", "persistentVolumeClaim: {claimName: one}", "all sandboxes would share it"},
		"no volume":     {"- name: workspace\n", "- name: other\n", "needs a volume named workspace"},
		"another kind":  {"kind: PersistentVolumeClaim", "kind: Secret", "it holds v1 Secret"},
		"broken":        {"kind: Pod", "kind: [", "not valid YAML"},
	} {
		text := strings.Replace(template, c.old, c.new, 1)
		if text == template {
			t.Fatalf("%s changes nothing", name)
		}
		if _, err := kubernetes.Parse([]byte(text)); err == nil || !strings.Contains(err.Error(), c.reason) {
			t.Errorf("%s: %v, want %q", name, err, c.reason)
		}
	}
}
