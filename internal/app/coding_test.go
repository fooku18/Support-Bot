package app

import (
	"maps"
	"strings"
	"testing"

	"lumi/internal/spec"
)

const podTemplate = `{apiVersion: v1, kind: Pod, spec: {runtimeClassName: gvisor, containers: [{name: sandbox}], volumes: [{name: workspace}]}}`

func TestSandboxSettingsThatDoNotFitAreRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-26", "SBX-32")
	needed := map[string]string{"DATABASE_URL": "postgres://db.example.com/lumi", "ENCRYPTION_KEY": "x", "MODEL_CATALOG": "[]", "MODEL_DEFAULT_KEY": "x"}
	for _, c := range []struct {
		given  map[string]string
		reason string
		most   int
	}{
		{map[string]string{}, "", 0},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_NETWORK": "n"}, "", 5},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_POD_TEMPLATE": podTemplate, "SANDBOX_MAX": "12", "SANDBOX_PROXY": "http://egress:3128"}, "", 12},
		{map[string]string{"SANDBOX_IMAGE": "x"}, "SANDBOX_IMAGE needs either", 0},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_NETWORK": "n", "SANDBOX_POD_TEMPLATE": podTemplate}, "SANDBOX_IMAGE needs either", 0},
		{map[string]string{"SANDBOX_NETWORK": "n"}, "SANDBOX_IMAGE is not set", 0},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_POD_TEMPLATE": strings.Replace(podTemplate, "gvisor", "''", 1)}, "SANDBOX_POD_TEMPLATE: the pod needs a runtimeClassName", 5},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_NETWORK": "n", "SANDBOX_MAX": "0"}, "SANDBOX_MAX must be", 0},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_NETWORK": "n", "SANDBOX_PROXY": "egress:3128"}, "SANDBOX_PROXY must be", 5},
		{map[string]string{"SANDBOX_IMAGE": "x", "SANDBOX_POD_TEMPLATE": podTemplate, "SANDBOX_PROXY": "http://$(LUMI_EGRESS_SERVICE_HOST):3128"}, "SANDBOX_PROXY must be", 5},
	} {
		env := maps.Clone(needed)
		maps.Copy(env, c.given)
		got, err := readConfig(func(name string) string { return env[name] }, nil)
		if (err == nil) != (c.reason == "") || err != nil && !strings.HasPrefix(err.Error(), c.reason) || got.Sandboxes.most != c.most {
			t.Errorf("%v: at most %d, %v; want %d, %q", c.given, got.Sandboxes.most, err, c.most, c.reason)
		}
	}
}
