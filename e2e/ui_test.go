package e2e

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeoidc"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

const publicURL = "https://lumi.example.com"

type reader struct {
	t       *testing.T
	p       *world.Process
	cookies []string
}

func (r *reader) ask(method, path string, form url.Values, header ...string) (*http.Response, string) {
	r.t.Helper()
	req, err := http.NewRequestWithContext(r.t.Context(), method, r.p.URL(path), strings.NewReader(form.Encode()))
	if err != nil {
		r.t.Fatal(err)
	}
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Cookie", strings.Join(r.cookies, "; "))
	if method == http.MethodPost {
		req.Header.Set("Origin", publicURL)
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		r.t.Fatal(err)
	}
	for _, c := range res.Cookies() {
		r.cookies = append(r.cookies, c.Name+"="+c.Value)
	}
	return res, string(body)
}

func TestTheSettingsOfARunningBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-1", "UIX-3", "UIX-11", "UIX-29", "CMD-12")
	w := world.New(t)
	single := fakeoidc.New()
	single.Person(map[string]any{"email": "colleague@example.com", "email_verified": true})
	w.Proxy.Handle(fakeoidc.Host, single)
	for name, value := range map[string]string{
		"ADMIN_PUBLIC_URL": publicURL, "ADMIN_OIDC_ISSUER": fakeoidc.Issuer, "ADMIN_OIDC_CLIENT_ID": fakeoidc.ClientID,
		"ADMIN_OIDC_CLIENT_SECRET": fakeoidc.ClientSecret, "ADMIN_OIDC_EMAIL_DOMAINS": "example.com",
	} {
		w.Env[name] = value
	}
	channel, user := w.Channel("alerts")
	password := w.Command("admin", "boss")
	p := w.Start()

	chief := &reader{t: t, p: p}
	if res, _ := chief.ask("GET", "/audit", nil); res.Header.Get("Location") != "/login?next=%2Faudit" {
		t.Errorf("a stranger gets %d %s", res.StatusCode, res.Header.Get("Location"))
	}
	if res, _ := chief.ask("POST", "/login", url.Values{"name": {"boss"}, "password": {password}, "next": {"/admins"}}); res.StatusCode != http.StatusSeeOther {
		t.Fatalf("the printed password: %d", res.StatusCode)
	}
	if res, body := chief.ask("GET", "/admins", nil); res.StatusCode != http.StatusOK || !strings.Contains(body, "boss") {
		t.Errorf("the accounts: %d", res.StatusCode)
	}

	other := &reader{t: t, p: p}
	start, _ := other.ask("GET", "/login/oidc", nil)
	atProvider := fakehost.New(t, single)
	atProvider.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := atProvider.Get(start.Header.Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	other.ask("GET", strings.TrimPrefix(res.Header.Get("Location"), publicURL), nil)
	if res, body := other.ask("GET", "/account", nil); res.StatusCode != http.StatusOK || !strings.Contains(body, "colleague@example.com") {
		t.Errorf("after single sign-on: %d", res.StatusCode)
	}

	token := w.Command("token", "nightly")
	list, body := (&reader{t: t, p: p}).ask("GET", "/api/installations", nil, "Authorization", "Bearer "+token)
	if list.StatusCode != http.StatusOK || !strings.Contains(body, fakeslack.TeamID) {
		t.Errorf("the printed token: %d %s", list.StatusCode, body)
	}
	_, page := chief.ask("GET", "/workspaces/"+fakeslack.TeamID+"/channels/"+channel+"/settings", nil)
	_, fingerprint, _ := strings.Cut(page, `name="fingerprint" value="`)
	fingerprint, _, _ = strings.Cut(fingerprint, `"`)
	saved, _ := chief.ask("POST", "/workspaces/"+fakeslack.TeamID+"/channels/"+channel+"/settings", url.Values{"fingerprint": {fingerprint}, "model": {"opus"}, "instructions": {"Synthetic instructions."}})
	if saved.StatusCode != http.StatusSeeOther {
		t.Fatalf("saving: %d", saved.StatusCode)
	}
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY with the new settings"), 1)
	used := false
	for _, r := range w.Model.Requests() {
		used = used || r.Model == "claude-opus-5-5" && strings.Contains(r.SystemText(), "Synthetic instructions.")
	}
	if !used {
		t.Error("the answer did not use the saved settings")
	}
	w.Say(channel, user, "", "!config")
	p.Until("the answer to !config", func() bool { return len(w.Slack.Ephemerals(user)) == 1 })
	if entry := w.Slack.Ephemerals(user)[0]; !strings.Contains(string(entry.Blocks), `"url":"`+publicURL+"/workspaces/"+fakeslack.TeamID+"/channels/"+channel+`/settings"`) {
		t.Errorf("!config does not lead to the settings: %s", entry.Blocks)
	}
	if strings.Contains(p.Log(), password) || strings.Contains(p.Log(), token) {
		t.Error("the log holds a password or a token")
	}
}

func TestAScheduleFromThePagesPosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-9", "UIX-43")
	w := world.New(t)
	w.Env["ADMIN_PUBLIC_URL"] = publicURL
	channel, user := w.Channel("alerts")
	password := w.Command("admin", "boss")
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Text("None is open.") })
	chief := &reader{t: t, p: w.Start()}
	chief.ask("POST", "/login", url.Values{"name": {"boss"}, "password": {password}})
	all := "/workspaces/" + fakeslack.TeamID + "/channels/" + channel + "/schedules"
	_, page := chief.ask("GET", all+"/new", nil)
	_, fingerprint, _ := strings.Cut(page, `name="fingerprint" value="`)
	fingerprint, _, _ = strings.Cut(fingerprint, `"`)
	added, page := chief.ask("POST", all, url.Values{
		"fingerprint": {fingerprint}, "name": {"Alerts"}, "instructions": {"List the open alerts."}, "cron": {"0 9 1 1 *"}, "timezone": {"Europe/Berlin"}, "creator": {user},
	})
	one := added.Header.Get("Location")
	if !strings.HasPrefix(one, all+"/") {
		t.Fatalf("adding answers %d: %s", added.StatusCode, page)
	}
	if res, page := chief.ask("POST", one+"/run", nil); res.StatusCode != http.StatusSeeOther {
		t.Fatalf("running it answers %d: %s", res.StatusCode, page)
	}
	postedOnce(t, w, channel, strings.TrimPrefix(one, all+"/"), "None is open.")
}

func TestWithoutAnAddressThereAreNoPages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-1", "UIX-37")
	w := world.New(t)
	p := w.Start()
	for path, want := range map[string]int{"/healthz": http.StatusOK, "/login": http.StatusNotFound, "/api/installations": http.StatusNotFound} {
		if got, err := p.Get(path); err != nil || got != want {
			t.Errorf("%s: %d %v", path, got, err)
		}
	}
}
