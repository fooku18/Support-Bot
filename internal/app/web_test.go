package app

import (
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
	"lumi/internal/ui"
)

func TestTheSettingsOfThePages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-1", "UIX-3", "UIX-5", "UIX-13")
	single := map[string]string{"ADMIN_OIDC_ISSUER": "https://login.example.com", "ADMIN_OIDC_CLIENT_ID": "lumi", "ADMIN_OIDC_CLIENT_SECRET": "synthetic", "ADMIN_OIDC_EMAIL_DOMAINS": "Example.com, example.org"}
	with := func(also map[string]string, without ...string) map[string]string {
		out := map[string]string{}
		for _, m := range []map[string]string{single, also} {
			for name, value := range m {
				if !slices.Contains(without, name) {
					out[name] = value
				}
			}
		}
		return out
	}
	for _, c := range []struct {
		env     map[string]string
		problem string
	}{
		{nil, ""},
		{with(map[string]string{"ADMIN_PASSWORD_LOGIN": "false", "SLACK_CLIENT_ID": "1", "SLACK_CLIENT_SECRET": "synthetic", "ADMIN_PUBLIC_URL": "https://lumi.example.com/"}), ""},
		{map[string]string{"ADMIN_PUBLIC_URL": "http://lumi.example.com"}, "ADMIN_PUBLIC_URL must be"},
		{map[string]string{"ADMIN_PUBLIC_URL": "https://lumi.example.com/settings"}, "ADMIN_PUBLIC_URL must be"},
		{with(nil, "ADMIN_OIDC_EMAIL_DOMAINS"), "ADMIN_OIDC_EMAIL_DOMAINS belong together"},
		{with(map[string]string{"ADMIN_OIDC_EMAIL_DOMAINS": "example.com, @example.org"}), "ADMIN_OIDC_EMAIL_DOMAINS must be domains"},
		{with(map[string]string{"ADMIN_OIDC_EMAIL_DOMAINS": ","}), "ADMIN_OIDC_EMAIL_DOMAINS must be domains"},
		{with(map[string]string{"ADMIN_OIDC_ISSUER": "http://login.example.com"}), "ADMIN_OIDC_ISSUER must be"},
		{map[string]string{"ADMIN_PASSWORD_LOGIN": "false"}, "leaves no way to sign in"},
		{map[string]string{"ADMIN_PASSWORD_LOGIN": "no"}, "must be true or false"},
		{map[string]string{"SLACK_CLIENT_ID": "1"}, "SLACK_CLIENT_ID and SLACK_CLIENT_SECRET belong together"},
	} {
		required := map[string]string{"DATABASE_URL": "x", "ENCRYPTION_KEY": "x", "MODEL_CATALOG": "x", "MODEL_DEFAULT_KEY": "x"}
		read, err := ReadConfig(func(name string) string { return c.env[name] + required[name] }, nil)
		if c.problem == "" && err != nil || c.problem != "" && (err == nil || !strings.Contains(err.Error(), c.problem)) {
			t.Errorf("%v: %v", c.env, err)
		}
		if c.problem != "" {
			continue
		}
		var out ui.Config
		read.Pages.into(&out)
		if c.env == nil {
			if !out.Passwords || out.SingleSignOn != nil || out.PublicURL != "" {
				t.Errorf("without settings: %+v", out)
			}
			continue
		}
		if out.Passwords || out.PublicURL != "https://lumi.example.com" || out.SlackApp.ClientID != "1" || out.SingleSignOn.Callback != "https://lumi.example.com/login/oidc/callback" || !out.SingleSignOn.Allows("colleague@example.com") || !out.SingleSignOn.Allows("colleague@example.org") {
			t.Errorf("with all settings: %+v %+v", out, out.SingleSignOn)
		}
	}
}

func TestTheHealthOfTheProcess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-37")
	d := dbtest.New(t)
	state := &health{db: d}
	says := func(status int) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) })
	}
	routes := state.routes(says(http.StatusTeapot), says(http.StatusAccepted))
	ask := func(path string) (int, string) {
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+path, nil))
		body, _ := io.ReadAll(w.Body)
		return w.Code, strings.TrimSpace(string(body))
	}
	if status, body := ask("/healthz"); status != http.StatusOK || body != `{"database":true}` {
		t.Errorf("with a database: %d %s", status, body)
	}
	if status, _ := ask("/anything"); status != http.StatusTeapot {
		t.Errorf("the pages answer %d", status)
	}
	if status, _ := ask("/hooks/channel/any"); status != http.StatusAccepted {
		t.Errorf("the webhooks answer %d", status)
	}
	d.Close()
	if status, body := ask("/healthz"); status != http.StatusServiceUnavailable || body != `{"database":false}` {
		t.Errorf("without a database: %d %s", status, body)
	}
}
