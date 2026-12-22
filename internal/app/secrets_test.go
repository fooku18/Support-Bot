package app

import (
	"regexp"
	"strings"
	"testing"

	"lumi/internal/redact"
	"lumi/internal/spec"
)

func TestTheSecretsOfTheProcessAreHidden(t *testing.T) {
	spec.Covers(t, "TOL-13")
	named := regexp.MustCompile(`(KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL)$`)
	env := map[string]string{}
	var c Config
	for _, v := range c.variables() {
		env[v.name] = "synthetic value of " + v.name
		if named.MatchString(v.name) && v.name != "MODEL_DEFAULT_KEY" && !v.secret {
			t.Errorf("%s looks like a secret but is not marked as one", v.name)
		}
	}
	env["DATABASE_URL"] = "postgres://lumi:looks-harmless@db.example.com/lumi"
	c, err := ReadConfig(func(name string) string { return env[name] }, nil)
	if err != nil {
		t.Fatal(err)
	}
	c.holdSecrets()
	for _, v := range c.variables() {
		got := redact.Secrets("it is " + env[v.name] + ".")
		if v.secret != strings.Contains(got, "it is [redacted].") {
			t.Errorf("%s: secret=%v, shown as %q", v.name, v.secret, got)
		}
	}
	if got := redact.Secrets("the password looks-harmless"); got != "the password [redacted]" {
		t.Error(got)
	}
}
