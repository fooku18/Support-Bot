package redact_test

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/patience"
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
	known := map[string]string{}
	masked := redact.Mask(text, func(secret string) string {
		marker := fmt.Sprintf("[secret-%x]", sha256.Sum256([]byte(secret)))[:18] + "]"
		known[marker] = secret
		return marker
	})
	hidden, back := masked, masked
	for range known {
		for marker, secret := range known {
			back = strings.ReplaceAll(back, marker, secret)
			hidden = strings.ReplaceAll(hidden, marker, "[redacted]")
		}
	}
	if same := strings.ReplaceAll(want, "[private key withheld]", "[redacted]"); hidden != same && same == redact.Secrets(same) {
		t.Errorf("%s\nmasked  %s\nwant    %s", text, masked, want)
	}
	if again := redact.Text(masked); back != text || again != masked {
		t.Errorf("%s\nmasked  %s\nagain   %s\nback    %s", text, masked, again, back)
	}
}

func TestSecretsAreHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-12")
	for _, token := range []string{
		fake("glpat-", 20), fake("glpat-", 20) + ".01.fake00000", fake("gldt-", 20), fake("glrt-", 20), fake("glcbt-", 20), fake("gloas-", 40),
		fake("ghp_", 36), fake("ghs_", 36), fake("github_pat_", 60), fake("xoxb-", 20), fake("xoxe-", 30), fake("xapp-1-", 30),
		fake("sk-", 24), fake("sk-ant-", 40), fake("ATATT3x", 40), fake("ddpat_", 20), "AKIA" + strings.Repeat("FAKE", 4),
		fake("AIza", 35), fake("hvs.", 40), fake("eyJ", 20) + "." + fake("eyJ", 20) + "." + fake("", 30),
		fake("sk_live_", 24), fake("npm_", 36), fake("glsa_", 32), fake("ya29.", 40), fake("GOCSPX-", 28), "SG." + fake("", 22) + "." + fake("", 43),
	} {
		check(t, "value "+token+" here", "value [redacted] here")
		check(t, `line one\n`+token+`\ttwo`, `line one\n[redacted]\ttwo`)
		check(t, "https://example.com/?next=%2Fx%3D"+token, "https://example.com/?next=%2Fx%3D[redacted]")
		check(t, `{\"url\": \"`+token+`\"}`, `{\"url\": \"[redacted]\"}`)
	}
	key := pem("BEGIN", "RSA ") + "\nFAKEKEYMATERIAL\n" + pem("END", "RSA ")
	for _, c := range [][2]string{
		{"key:\n" + key + "\nafter", "key:\n[private key withheld]\nafter"},
		{"key:\n" + pem("BEGIN", "EC ") + "\nFAKEKEYMATERIAL\nmore", "key:\n[private key withheld]"},
		{"lines 40 to 43:\n+" + strings.Repeat("Fake", 16) + "\n+" + strings.Repeat("Key0", 8) + "\n+" + pem("END", "RSA ") + "\nafter", "lines 40 to 43:\n[private key withheld]\nafter"},
		{"sent Basic ZmFrZTpmYWtlLXZhbHVl", "sent Basic [redacted]"},
		{"tls.key: " + base64.StdEncoding.EncodeToString([]byte(key)), "tls.key: [redacted]"},
		{"sent Basic dXNlcjpwYXNz", "sent Basic [redacted]"},
		{`log: sent\nBearer fake0bearer.value`, `log: sent\nBearer [redacted]`},
		{`request\nAuthorization: hunter2`, `request\nAuthorization: [redacted]`},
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
		{"password: hunter2abc", "password: [redacted]"},
		{`password: "hunter2"`, `password: "[redacted]"`},
		{"token: 0123456789abcdef", "token: [redacted]"},
		{"MYSQL_ROOT_PASSWORD: example", "MYSQL_ROOT_PASSWORD: [redacted]"},
		{"DB_PASSWORD: example # for tests", "DB_PASSWORD: [redacted] # for tests"},
		{"url: x?p=${DB_PASSWORD:-fake0default}", "url: x?p=${DB_PASSWORD:[redacted]}"},
		{"send `Authorization: Bearer fake` first", "send `Authorization: [redacted]` first"},
		{"X-Api-Key: 0123456789abcdef", "X-Api-Key: [redacted]"},
		{`curl -H "X-Vault-Token: 0123456789abcdef" https://example.com`, `curl -H "X-Vault-Token: [redacted]" https://example.com`},
		{`clientSecret: "fake value"`, `clientSecret: "[redacted]"`},
		{"PGPASSWORD=fake psql", "PGPASSWORD=[redacted] psql"},
		{"MYSQL_PWD=fake DB_PASS=fake", "MYSQL_PWD=[redacted] DB_PASS=[redacted]"},
		{"DD_APP_KEY=fake ENCRYPTION_KEY=fake", "DD_APP_KEY=[redacted] ENCRYPTION_KEY=[redacted]"},
		{"DB_PASSWORD=fa&ke;as)si<gn|x next", "DB_PASSWORD=[redacted] next"},
		{`config["db_password"] = "fake"`, `config["db_password"] = "[redacted]"`},
		{`'db_password' => 'fake',`, `'db_password' => '[redacted]',`},
		{"grant_type=x%26client_secret%3Dfake%26scope%3Dall", "grant_type=x%26client_secret%3D[redacted]%26scope%3Dall"},
		{"- name: DB_PASSWORD\n  value: fake\n", "- name: DB_PASSWORD\n  value: [redacted]\n"},
		{`<add key="DbPassword" value="fake" />`, `<add key="DbPassword" value="[redacted]" />`},
		{`token = os.getenv("API_TOKEN", "fake0fallback0value")`, "token = [redacted]"},
		{"clone https://0123456789abcdef0123@example.com/g/p.git", "clone https://[redacted]@example.com/g/p.git"},
		{"post to https://hooks.slack.com/services/T0123456789/B0123456789/fake", "post to https://hooks.slack.com/services/[redacted]"},
		{"post to https://lumi.example.com/hooks/channel/0123456789ab." + strings.Repeat("x", 43), "post to https://lumi.example.com/hooks/channel/0123456789ab.[redacted]"},
		{"user=x password=letters, host=y", "user=x password=[redacted], host=y"},
		{"db.password=only.letters", "db.password=[redacted]"},
		{`password: str = "fake0value"`, `password: str = "[redacted]"`},
		{"password: hunter2", "password: [redacted]"},
		{`log {\\\"db_password\\\":\\\"fake\\\",\\\"n\\\":1}`, `log {\\\"db_password\\\":\\\"[redacted]\\\",\\\"n\\\":1}`},
		{`docker run -e "APP_PASSWORD=fake \"first\" second" image`, `docker run -e "APP_PASSWORD=[redacted]" image`},
	} {
		check(t, c[0], c[1])
	}
}

func TestSecretsInJSONAreHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-12", "TOL-14")
	token := fake("glpat-", 20)
	in := `{"id": 12345678901234567890, "deploy_token": "short", "list_token": ["a", "b"], "next_page_token": "abc", "other_token": "${API_TOKEN}",
		"apiKey": "short", "token": "0123456789abcdef", "secret": "the word", "variables": [{"key": "DB_PASSWORD", "value": "short"}, {"key": "REGION", "value": "short"}],
		"log": "{\"text\":\"{\\\"text\\\":\\\"{\\\\\\\"db_password\\\\\\\":\\\\\\\"fake\\\\\\\"}\\\"}\"}",
		"note": "DB_PASSWORD=\"fake\" <b>", "` + token + `": {"text": "caf\u00e9 ` + strings.Replace(token, "g", `\u0067`, 1) + `"}, "url": "https:\/\/example.com"}`
	want := `{"id": 12345678901234567890, "deploy_token": "[redacted]", "list_token": ["[redacted]", "[redacted]"], "next_page_token": "abc", "other_token": "${API_TOKEN}",
		"apiKey": "[redacted]", "token": "[redacted]", "secret": "the word", "variables": [{"key": "DB_PASSWORD", "value": "[redacted]"}, {"key": "REGION", "value": "short"}],
		"log": "{\"text\":\"{\\\"text\\\":\\\"{\\\\\\\"db_password\\\\\\\":\\\\\\\"[redacted]\\\\\\\"}\\\"}\"}",
		"note": "DB_PASSWORD=\"[redacted]\" <b>", "[redacted]": {"text": "café [redacted]"}, "url": "https:\/\/example.com"}`
	if got := redact.Text(in); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestTextThatOnlyLooksSecretStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-14")
	dashes := strings.Repeat("-", 5)
	for _, text := range []string{
		"tokenizer=fast and token_count=3",
		"https://example.com/g/p and ssh://git@example.com/g/p.git",
		"https://user:${TOKEN}@example.com/g/p.git",
		"AKIA is a prefix; AKIA123 is too short",
		"ghp_short and gh_pages and sk-learn-pipeline-for-text-classification",
		"feature/task-1234-fix-the-risk-assessment-page", "fix/glpat-rotation-2025-for-the-team", "sk-learn-pipeline-for-text-classification-2",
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
		"const token = await store.botToken(teamId);", "token = csrf) =>", `token := os.Getenv("API_TOKEN")`, "password = var.db_password",
		"Client(token=get_token())", "this.token = token;", "secret = randomBytes(32).toString('base64url');", "tokens.map((token) => token.value)",
		"password = String(req.body.password ?? '');", "apiKey: process.env.API_KEY,", "headers: { 'private-token': token }",
		"const token = (getValue('SECRET_TOKEN') ?? '').trim();", "CHARS_PER_TOKEN = 3", "ROWS_PER_PASS = 50;", "{ name: 'A_TOKEN', value: options.token },",
		"A_TOKEN: ${B_TOKEN:?token required}", "A_TOKEN: ${B_TOKEN:-}", "- `Authorization:` and `Proxy-Authorization:` go", `/^Authorization:\s*Bearer\s+(\S+)$/`,
		"Send `Authorization: Bearer <TOKEN>`, `/health` too", `headers = {"Authorization": f"Bearer {token}"}`, "{authorization:'Bearer '+process.env.A_TOKEN}}).then(r => 'x')",
		"authorization: `Bearer ${INTERNAL}`,", "authorization: `Basic ${encode(`${a}:${b}`)}`,", `{"Authorization": "Bearer " + token}`, "API_TOKEN: string;", "API_KEY: str",
		`password: "Password"`, `token: "Enter your token 2"`, "secret: grafana-admin-2", `token="$1"`, "nextPageToken: abc123def456",
		"token = <-ch", "DB_PASSWORD={{ .Values.password }}", `DB_PASSWORD: "{{ .Values.password }}"`, `f"password={password}"`, "DB_PASSWORD=%DB_PASSWORD%", "password=****",
		"Client(token=self.token)", "password: str", "SELECT id FROM t WHERE token = $1",
		"Authorization:\nnext-line-value", "PRIVATE-TOKEN:\nnext-line-value",
	} {
		check(t, text, text)
	}
}

func TestHeldCredentialsAreHiddenInEveryForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-13")
	secret := `plain words & "quotes" é`
	check(t, "before "+secret, "before "+secret)
	redact.Hold(secret)
	redact.Hold("short")
	quoted, _ := json.Marshal(secret)
	check(t, "a "+secret+" b", "a [redacted] b")
	check(t, "a short b", "a short b")
	check(t, string(quoted), `"[redacted]"`)
	check(t, `log {"a":"plain words & \"quotes\" é"}`, `log {"a":"[redacted]"}`)
	check(t, "x="+url.QueryEscape(secret), "x=[redacted]")
	for _, user := range []string{"", "u", "us", "use"} {
		encoded := base64.StdEncoding.EncodeToString([]byte(user + secret))
		if got := redact.Secrets(encoded); !strings.Contains(got, redact.Mark) || len(got) > len(redact.Mark)+8 {
			t.Errorf("%q became %q", encoded, got)
		}
	}
	if got := redact.Text(`{"a":` + string(quoted) + `}`); got != `{"a":"[redacted]"}` {
		t.Error(got)
	}
	redact.Hold("another held secret")
	redact.Release(secret)
	check(t, "a "+secret+" b", "a "+secret+" b")
	check(t, "a another held secret b", "a [redacted] b")
}

func TestLongRunsTakeLinearTime(t *testing.T) {
	t.Parallel()
	took := func(start, repeated string, length int) time.Duration {
		text := start + strings.Repeat(repeated, length/len(repeated))
		best := time.Hour
		for range 3 {
			best = min(best, patience.Work(func() { redact.Secrets(text) }))
		}
		return best
	}
	for _, c := range [][2]string{
		{"A_TOKEN=", "["}, {`A_TOKEN="`, `\x`}, {"", `A_TOKEN="`}, {"", "a_"}, {"", `\"`}, {"", "token = f("}, {"", "${token:"},
		{"", "authorization: a b c "}, {"", "A_TOKEN: x # "}, {"", "name=token value=f("}, {"", "A_TOKEN=<a"},
	} {
		if short, long := took(c[0], c[1], 2_000), took(c[0], c[1], 16_000); long > 20*short+20*time.Millisecond {
			t.Errorf("%s%s repeated: 2,000 characters took %s, 16,000 took %s", c[0], c[1], short, long)
		}
	}
}
