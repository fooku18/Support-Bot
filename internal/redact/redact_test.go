package redact_test

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/internal/redact"
	"lumi/internal/spec"
)

func fake(prefix string, length int) string {
	return prefix + strings.Repeat("fake0", length/5+1)[:length]
}

func pem(edge, kind string) string {
	dashes := strings.Repeat("-", 5)
	return dashes + edge + " " + kind + "PRIVATE KEY" + dashes
}

func check(t *testing.T, text, want string) {
	t.Helper()
	if got := redact.Secrets(text); got != want {
		t.Errorf("%s\nbecame  %s\nwant    %s", text, got, want)
	}
}

func TestSecretsAreHidden(t *testing.T) {
	spec.Covers(t, "TOL-12")
	for _, token := range []string{
		fake("glpat-", 20), fake("glpat-", 20) + ".01.fake00000", fake("gldt-", 20), fake("glrt-", 20), fake("glcbt-", 20), fake("gloas-", 40),
		fake("ghp_", 36), fake("ghs_", 36), fake("github_pat_", 60), fake("xoxb-", 20), fake("xoxe-", 30), fake("xapp-1-", 30),
		fake("sk-", 24), fake("sk-ant-", 40), fake("ATATT3x", 40), fake("ddpat_", 20), "AKIA" + strings.Repeat("FAKE", 4),
		fake("AIza", 35), fake("hvs.", 40), fake("eyJ", 20) + "." + fake("eyJ", 20) + "." + fake("", 30),
	} {
		check(t, "value "+token+" here", "value [redacted] here")
		check(t, `{\"url\": \"`+token+`\"}`, `{\"url\": \"[redacted]\"}`)
	}
	key := pem("BEGIN", "RSA ") + "\nFAKEKEYMATERIAL\n" + pem("END", "RSA ")
	for _, c := range [][2]string{
		{"key:\n" + key + "\nafter", "key:\n[private key withheld]\nafter"},
		{"key:\n" + pem("BEGIN", "EC ") + "\nFAKEKEYMATERIAL\nmore", "key:\n[private key withheld]"},
		{"sent Basic ZmFrZTpmYWtlLXZhbHVl", "sent Basic [redacted]"},
		{"sent Bearer fake0bearer.value", "sent Bearer [redacted]"},
		{"Authorization: Token fake-header-value", "Authorization: [redacted]"},
		{"Authorization: hunter2", "Authorization: [redacted]"},
		{`{"Authorization": "Token fake-header-value", "next": 1}`, `{"Authorization": "[redacted]", "next": 1}`},
		{`{\"Authorization\": \"Token fake\\\"value\", \"n\": 1}`, `{\"Authorization\": \"[redacted]\", \"n\": 1}`},
		{`Authorization: "Token" fake-secret`, "Authorization: [redacted]"},
		{`curl -H "Authorization: Bearer abc" -H "Job-Token: fake" https://example.com`, `curl -H "Authorization: [redacted]" -H "Job-Token: [redacted]" https://example.com`},
		{`{\"PRIVATE-TOKEN\": \"fake-value\"}`, `{\"PRIVATE-TOKEN\": \"[redacted]\"}`},
		{"job-token='fake-value' x", "job-token='[redacted]' x"},
		{"GET https://example.com/api?private_token=fake-1&page=2", "GET https://example.com/api?private_token=[redacted]&page=2"},
		{"GET /api?token=fake#top", "GET /api?token=[redacted]#top"},
		{"clone https://ci-user:fake-password@example.com/g/p.git", "clone https://[redacted]@example.com/g/p.git"},
		{`"postgres://:p@ss@db.example.com/x"`, `"postgres://[redacted]@db.example.com/x"`},
		{"DB_PASSWORD=fake-assign", "DB_PASSWORD=[redacted]"},
		{"db_password=fake-assign next", "db_password=[redacted] next"},
		{"AWS_SECRET_ACCESS_KEY=fake/assign", "AWS_SECRET_ACCESS_KEY=[redacted]"},
		{"password=hunter2", "password=[redacted]"},
		{`export API_TOKEN="fake assign"`, `export API_TOKEN="[redacted]"`},
		{"SIGNING_SECRET := fake-assign", "SIGNING_SECRET := [redacted]"},
		{"DEPLOY_TOKEN=fake-assign; make deploy", "DEPLOY_TOKEN=[redacted]; make deploy"},
		{`  REGISTRY_PASSWORD: "fake-assign"`, `  REGISTRY_PASSWORD: "[redacted]"`},
		{"  REGISTRY_PASSWORD: fake0assign", "  REGISTRY_PASSWORD: [redacted]"},
		{`{\"SERVICE_TOKEN\": \"fake\\\"assign\", \"n\": 1}`, `{\"SERVICE_TOKEN\": \"[redacted]\", \"n\": 1}`},
		{`env: "CACHE_TOKEN=\"fake assign\""`, `env: "CACHE_TOKEN=\"[redacted]\""`},
		{`X_SECRET="fake\"assign"`, `X_SECRET="[redacted]"`},
		{`DB_PASSWORD=$'fake\'assign' next`, `DB_PASSWORD=$'[redacted]' next`},
		{`DB_PASSWORD=fake\ assign next`, "DB_PASSWORD=[redacted] next"},
		{`DB_PASSWORD='fa'part"two"end`, "DB_PASSWORD=[redacted]"},
		{"DB_PASSWORD='fake unclosed\nnext line", "DB_PASSWORD=[redacted]\nnext line"},
		{"DB_PASSWORD=[MASKED]fake-assign", "DB_PASSWORD=[redacted]"},
		{"A_TOKEN=${VAR:-fake-value}", "A_TOKEN=[redacted]"},
		{`docker run -e "APP_PASSWORD=fake \"first\" second" image`, `docker run -e "APP_PASSWORD=[redacted]" image`},
	} {
		check(t, c[0], c[1])
	}
}

func TestSecretsInJSONAreHidden(t *testing.T) {
	spec.Covers(t, "TOL-12", "TOL-14")
	token := fake("glpat-", 20)
	in := `{"id": 12345678901234567890, "deploy_token": "short", "list_token": ["a", "b"], "next_page_token": "abc", "other_token": "${API_TOKEN}",
		"note": "DB_PASSWORD=\"fake\" <b>", "` + token + `": {"text": "caf\u00e9 ` + strings.Replace(token, "g", `\u0067`, 1) + `"}, "url": "https:\/\/example.com"}`
	want := `{"id": 12345678901234567890, "deploy_token": "[redacted]", "list_token": ["[redacted]", "[redacted]"], "next_page_token": "abc", "other_token": "${API_TOKEN}",
		"note": "DB_PASSWORD=\"[redacted]\" <b>", "[redacted]": {"text": "café [redacted]"}, "url": "https:\/\/example.com"}`
	if got := string(redact.JSON(json.RawMessage(in))); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestTextThatOnlyLooksSecretStays(t *testing.T) {
	spec.Covers(t, "TOL-14")
	dashes := strings.Repeat("-", 5)
	for _, text := range []string{
		"tokenizer=fast and token_count=3",
		"https://example.com/g/p and ssh://git@example.com/g/p.git",
		"https://user:${TOKEN}@example.com/g/p.git",
		"AKIA is a prefix; AKIA123 is too short",
		"ghp_short and gh_pages and sk-learn-pipeline-for-text-classification",
		"feature/task-1234-fix-the-risk-assessment-page",
		"DB_PASSWORD=", `DB_PASSWORD=""`, "DB_PASSWORD=''",
		"API_TOKEN=${API_TOKEN}", `API_TOKEN="$(cat /run/token-file)"`, "API_TOKEN=${{ secrets.API_TOKEN }}", "API_TOKEN=<your token>",
		"CI_JOB_TOKEN=[MASKED]", `DB_PASSWORD="[redacted]"`,
		`if [ "$DEPLOY_TOKEN" == "" ]; then exit 1; fi`,
		"assert(DEPLOY_TOKEN === expected)",
		"Set DEPLOY_TOKEN in the CI settings.",
		"token: required", "api_token: string",
		"GET /api?page_token=abc123def456&next_page_token=x1",
		dashes + "BEGIN PUBLIC KEY" + dashes + "\nFAKEPUBLICKEY",
		"Use the token from the vault; never paste it.",
		"Basic authentication is off, bearer authentication is on.",
		"Authorization: Bearer $API_TOKEN", `-H "Authorization: Bearer <token>"`,
		"Fix authorization: people without a role could read it.",
		"Authorization:\nnext-line-value", "PRIVATE-TOKEN:\nnext-line-value",
	} {
		check(t, text, text)
	}
}

func TestHeldCredentialsAreHiddenInEveryForm(t *testing.T) {
	spec.Covers(t, "TOL-13")
	secret := `plain words & "quotes" é`
	check(t, "before "+secret, "before "+secret)
	redact.Hold(secret)
	redact.Hold("short")
	quoted, _ := json.Marshal(secret)
	check(t, "a "+secret+" b", "a [redacted] b")
	check(t, "a short b", "a short b")
	check(t, string(quoted), `"[redacted]"`)
	check(t, "x="+url.QueryEscape(secret), "x=[redacted]")
	for _, user := range []string{"", "u", "us", "use"} {
		encoded := base64.StdEncoding.EncodeToString([]byte(user + secret))
		if got := redact.Secrets(encoded); !strings.Contains(got, redact.Mark) || len(got) > len(redact.Mark)+8 {
			t.Errorf("%q became %q", encoded, got)
		}
	}
	if got := string(redact.JSON(json.RawMessage(`{"a":` + string(quoted) + `}`))); got != `{"a":"[redacted]"}` {
		t.Error(got)
	}
}

func TestLongRunsTakeLinearTime(t *testing.T) {
	started := time.Now()
	for _, text := range []string{
		"A_TOKEN=" + strings.Repeat("[", 100_000),
		`A_TOKEN="` + strings.Repeat(`\x`, 100_000),
		strings.Repeat(`A_TOKEN="`, 20_000),
		strings.Repeat("a_", 100_000),
		strings.Repeat(`\"`, 100_000),
	} {
		redact.Secrets(text)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Errorf("took %s", took)
	}
}
