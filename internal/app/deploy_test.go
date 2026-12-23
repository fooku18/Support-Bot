package app

import (
	"bytes"
	"errors"
	"io"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"lumi/internal/egress"
	"lumi/internal/spec"
)

type manifest struct {
	Kind     string
	Metadata struct{ Name string }
	Data     map[string]string
	Secrets  map[string]string `yaml:"stringData"`
	Services map[string]struct {
		Command     []string
		Environment map[string]string
	}
	Spec struct {
		Template struct {
			Spec struct {
				Containers []struct {
					Name string
					Env  []struct{ Name, Value string }
				}
			}
		}
	}
}

func deployed(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile("../../deploy/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func manifests(t *testing.T, name string) (out []manifest) {
	t.Helper()
	for all := yaml.NewDecoder(bytes.NewReader(deployed(t, name))); ; {
		var one manifest
		err := all.Decode(&one)
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		out = append(out, one)
	}
}

func starts(t *testing.T, where string, given map[string]string, beside []string, read func(env func(string) string) error) (known []string) {
	t.Helper()
	filled := maps.Clone(given)
	for name, value := range map[string]string{
		"DATABASE_URL": "postgres://lumi:x@db.example.com/lumi", "ENCRYPTION_KEY": strings.Repeat("0a", 32), "NATIVE_ANTHROPIC_API_KEY": "synthetic",
	} {
		if _, named := given[name]; named {
			filled[name] = value
		}
	}
	if err := read(func(name string) string {
		known = append(known, name)
		return filled[name]
	}); err != nil {
		t.Errorf("%s does not start: %v", where, err)
	}
	for _, name := range slices.Sorted(maps.Keys(given)) {
		if !slices.Contains(known, name) && !slices.Contains(beside, name) {
			t.Errorf("%s sets %s, which nothing reads", where, name)
		}
	}
	return known
}

func server(env func(string) string) error {
	c, err := ReadConfig(env, os.ReadFile)
	return errors.Join(err, c.check())
}

func proxy(env func(string) string) error {
	_, err := egress.ReadConfig(env)
	return err
}

func TestTheFilesOfTheOperatorFitTheProgram(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-23")
	example := map[string]string{}
	for line := range strings.Lines(string(deployed(t, ".env.example"))) {
		if name, value, found := strings.Cut(strings.TrimSpace(line), "="); found {
			example[name] = strings.Trim(value, "'")
		}
	}
	var inserted []string
	for _, name := range []string{"compose.yaml", "compose.sandbox.yaml"} {
		for _, found := range regexp.MustCompile(`\$\{([A-Z_]+)`).FindAllSubmatch(deployed(t, name), -1) {
			inserted = append(inserted, string(found[1]))
			if _, named := example[string(found[1])]; !named {
				t.Errorf("%s needs %s, which .env.example does not name", name, found[1])
			}
		}
	}
	plain, sandbox := manifests(t, "compose.yaml")[0].Services, manifests(t, "compose.sandbox.yaml")[0].Services
	alone := maps.Clone(example)
	maps.Copy(alone, plain["lumi"].Environment)
	known := starts(t, "compose.yaml", alone, append(inserted, "GOMEMLIMIT"), server)
	maps.Copy(alone, sandbox["lumi"].Environment)
	starts(t, "compose.sandbox.yaml", alone, append(inserted, "GOMEMLIMIT"), server)
	allowed := maps.Clone(sandbox["egress"].Environment)
	allowed["EGRESS_HOSTS"], allowed["EGRESS_INTERNAL_HOSTS"] = "registry.npmjs.org", ""
	starts(t, "the proxy of compose.sandbox.yaml", allowed, nil, proxy)

	inside := map[string]string{}
	for _, one := range slices.Concat(manifests(t, "kubernetes/lumi.yaml"), manifests(t, "kubernetes/secret.example.yaml"), manifests(t, "kubernetes/sandboxes.yaml")) {
		if one.Metadata.Name == "lumi-egress" && one.Kind == "Deployment" {
			hosts := map[string]string{}
			for _, v := range one.Spec.Template.Spec.Containers[0].Env {
				hosts[v.Name] = v.Value
			}
			starts(t, "the proxy of sandboxes.yaml", hosts, nil, proxy)
			continue
		}
		maps.Copy(inside, one.Data)
		maps.Copy(inside, one.Secrets)
	}
	if inside["SANDBOX_POD_TEMPLATE"] == "" {
		t.Error("sandboxes.yaml has no template")
	}
	starts(t, "the server in Kubernetes", inside, nil, server)

	document, err := os.ReadFile("../../docs/operations.md")
	if err != nil {
		t.Fatal(err)
	}
	fixed := []string{"LISTEN", "HTTPS_PROXY", "DOCKER_HOST", "SANDBOX_POD_TEMPLATE"}
	for _, name := range known {
		if strings.HasSuffix(name, "_FILE") {
			continue
		}
		if !strings.Contains(string(document), "`"+name) {
			t.Errorf("docs/operations.md does not explain %s", name)
		}
		if _, named := alone[name]; !named && !slices.Contains(fixed, name) {
			t.Errorf(".env.example does not name %s", name)
		}
	}
}
