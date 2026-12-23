package app

import (
	"encoding/json"
	"errors"
	"log/slog"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"lumi/internal/redact"
	"lumi/internal/spec"
)

func TestTheLogHoldsNoSecret(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-22")
	redact.Hold("held by the program")
	var out strings.Builder
	log := NewLog(&out)
	log.With("url", "https://user:fake@example.com").Error("sent held by the program", "error", errors.New("DB_PASSWORD=fake"), "wait", time.Second,
		"all", []string{"held by the program", "alerts"}, slog.Group("in", "text", `{"api_token":"fake"}`))
	var line map[string]any
	if err := json.Unmarshal([]byte(out.String()), &line); err != nil {
		t.Fatalf("%v: %s", err, out.String())
	}
	delete(line, "time")
	want := map[string]any{"level": "ERROR", "msg": "sent [redacted]", "url": "https://[redacted]@example.com", "error": "DB_PASSWORD=[redacted]", "wait": 1e9,
		"all": []any{"[redacted]", "alerts"}, "in": map[string]any{"text": `{"api_token":"[redacted]"}`}}
	if !reflect.DeepEqual(line, want) {
		t.Errorf("logged %v\nwant   %v", line, want)
	}
}

func TestTheSecretsOfTheProcessAreHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-13")
	named := regexp.MustCompile(`(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS|DATABASE_URL)$`)
	env := map[string]string{}
	var c Config
	for _, v := range c.variables() {
		env[v.name] = "synthetic value of " + v.name
		if named.MatchString(v.name) && v.name != "MODEL_DEFAULT_KEY" && !v.secret {
			t.Errorf("%s looks like a secret but is not marked as one", v.name)
		}
	}
	env["DATABASE_URL"] = "postgres://lumi:looks-harmless@db.example.com/lumi"
	env["ADMIN_DATABASE_URL"] = "postgres://lumi:looks-harmless-too@db.example.com/old"
	env["ADMIN_PUBLIC_URL"], env["ADMIN_OIDC_ISSUER"], env["ADMIN_OIDC_EMAIL_DOMAINS"], env["ADMIN_PASSWORD_LOGIN"] = "https://lumi.example.com", "https://login.example.com", "example.com", "true"
	c, _ = ReadConfig(func(name string) string { return env[name] }, nil)
	c.holdSecrets()
	for _, v := range c.variables() {
		got := redact.Secrets("it is " + env[v.name] + ".")
		if v.secret != strings.Contains(got, "it is [redacted].") {
			t.Errorf("%s: secret=%v, shown as %q", v.name, v.secret, got)
		}
	}
	for _, password := range []string{"looks-harmless", "looks-harmless-too"} {
		if got := redact.Secrets("the password " + password); got != "the password [redacted]" {
			t.Error(got)
		}
	}
}
