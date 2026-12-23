package ui

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"html"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemcp"
	"lumi/e2e/fakeoidc"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/accounts"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/llm"
	"lumi/internal/oidc"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
	"lumi/internal/usage"
)

const (
	boss     = "boss"
	worker   = "worker"
	password = "a long enough password"
	team     = fakeslack.TeamID
	base     = "/workspaces/" + team
	alerts   = base + "/channels/" + rig.Channel
)

type site struct {
	*rig.Rig
	UI       *UI
	Accounts *accounts.Store
	Person   *fakeoidc.Provider
	Probe    func(context.Context, settings.Connection, settings.Credential) error
	Server   *fakemcp.Server
	log      safeText
	server   *httptest.Server
}

type safeText struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeText) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *safeText) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

var forge = settings.Kind{Name: "forge", Title: "Forge", About: "Reads the forge.", Fields: []settings.Field{
	{Name: "host", Label: "Host", Must: "a host such as forge.example.com", Like: `^[a-z.]+$`, Lower: true},
	{Name: "projects", Label: "Projects", Must: "paths such as group/project", Like: `^[a-z/]+$`, List: true, Optional: true},
	{Name: "token", Label: "Token", Secret: true},
	{Name: "second", Label: "Second token", Secret: true, Optional: true},
}}

var board = settings.Kind{Name: "board", Title: "Board", About: "Reads the board."}

func open(t *testing.T, change ...func(*Config)) *site {
	t.Helper()
	s := &site{Rig: rig.New(t), Person: fakeoidc.New(), Server: fakemcp.New("synthetic-bearer-token")}
	s.Accounts = accounts.New(s.DB, s.Clock.Now)
	models, err := llm.Open(`[{"key":"sonnet","route":"anthropic","model":"m","label":"Claude Sonnet"},{"key":"opus","route":"anthropic","model":"n","label":"Claude Opus"}]`,
		"sonnet", llm.Connections{Anthropic: llm.Connection{Key: "synthetic key"}}, http.DefaultClient, nil)
	s.Must(err)
	s.Settings.KnownModel = func(key string) bool { return models.Model(key).Key == key }
	s.server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.UI.ServeHTTP(w, r) }))
	s.server.StartTLS()
	t.Cleanup(s.server.Close)
	log := slog.New(slog.NewTextHandler(io.MultiWriter(&s.log), nil))
	c := Config{
		Settings: s.Settings, Accounts: s.Accounts, Guard: s.Guard, Models: models, Usage: &usage.Store{DB: s.DB, Log: log}, Slack: s.Transport, People: slackapi.NewPeople(s.Clock.Now), Passwords: true, PublicURL: s.server.URL, Log: log, Now: s.Clock.Now,
		SlackApp: SlackApp{fakeslack.ClientID, fakeslack.ClientSecret},
		SingleSignOn: &oidc.Provider{
			Issuer: fakeoidc.Issuer, ClientID: fakeoidc.ClientID, ClientSecret: fakeoidc.ClientSecret, Domains: []string{"example.com"},
			Callback: s.server.URL + "/login/oidc/callback", HTTP: fakehost.New(t, s.Person), Now: s.Clock.Now,
		},
		Toolbox: &tool.Toolbox{Settings: s.Settings, Log: log, Kinds: []tool.Integration{
			{Kind: forge, Probe: func(ctx context.Context, c settings.Connection, credential settings.Credential) error {
				if s.Probe == nil {
					return nil
				}
				return s.Probe(ctx, c, credential)
			}},
			{Kind: board},
			remotemcp.Integration(s.Settings, fakehost.New(t, s.Server), log),
		}},
	}
	for _, edit := range change {
		edit(&c)
	}
	s.UI = New(c)
	s.Must(s.Accounts.Add(t.Context(), "test", boss, password, true))
	s.Must(s.Accounts.Add(t.Context(), "test", worker, password, false))
	return s
}

func (s *site) connect(kind settings.Kind, label string, given map[string]any, credential settings.Credential) settings.Connection {
	s.T.Helper()
	c, err := rig.Connect(s.T.Context(), s.Settings, kind, label, given, credential)
	s.Must(err)
	return c
}

func (s *site) forge(label string) settings.Connection {
	return s.connect(forge, label, map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "synthetic-token"})
}

func (s *site) channel() settings.Channel {
	s.T.Helper()
	c, err := s.Settings.Channel(s.T.Context(), team, rig.Channel)
	s.Must(err)
	return c
}

func (s *site) latest() settings.Change {
	s.T.Helper()
	list, err := s.Settings.Changes(s.T.Context(), 1)
	s.Must(err)
	return list[0]
}

type browser struct {
	*site
	http *http.Client
}

type page_ struct {
	Path   string
	Status int
	Header http.Header
	Body   string
}

func (s *site) visitor() *browser {
	jar, err := cookiejar.New(nil)
	s.Must(err)
	client := *s.server.Client()
	client.Jar = jar
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &browser{s, &client}
}

func (s *site) signedIn(name string) *browser {
	s.T.Helper()
	b := s.visitor()
	if p := b.submit(b.open("/login"), "Sign in", "name", name, "password", password); p.Path != "/" || p.Status != http.StatusOK {
		s.T.Fatalf("%s is not signed in: %d %s\n%s", name, p.Status, p.Path, p.text())
	}
	return b
}

func (b *browser) send(method, path string, form url.Values, header ...string) page_ {
	b.T.Helper()
	req, err := http.NewRequestWithContext(b.T.Context(), method, b.server.URL+path, strings.NewReader(form.Encode()))
	b.Must(err)
	if method != http.MethodGet {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", b.server.URL)
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := b.http.Do(req)
	b.Must(err)
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	b.Must(err)
	p := page_{req.URL.RequestURI(), res.StatusCode, res.Header, string(body)}
	b.keep(method, p)
	return p
}

func (b *browser) follow(p page_) page_ {
	b.T.Helper()
	for range 5 {
		to := p.Header.Get("Location")
		if to == "" {
			return p
		}
		if !strings.HasPrefix(to, "/") {
			b.T.Fatalf("%s leads to %s", p.Path, to)
		}
		p = b.send(http.MethodGet, to, nil)
	}
	b.T.Fatalf("%s leads around in circles", p.Path)
	return p
}

func (b *browser) open(path string) page_ {
	b.T.Helper()
	return b.follow(b.send(http.MethodGet, path, nil))
}

func (b *browser) keep(method string, p page_) {
	b.T.Helper()
	folder := os.Getenv("LUMI_TEST_PAGES")
	if folder == "" || !strings.HasPrefix(p.Header.Get("Content-Type"), "text/html") {
		return
	}
	name := strings.Trim(regexp.MustCompile(`[^A-Za-z0-9_-]+`).ReplaceAllString(p.Path, "."), ".")
	name = cmp.Or(name, "overview")
	if method != http.MethodGet {
		name += ".after"
	}
	sheet, err := files.ReadFile("style.css")
	b.Must(err)
	b.Must(os.WriteFile(filepath.Join(folder, "style.css"), sheet, 0o644))
	page := strings.ReplaceAll(p.Body, `href="/style.css`, `href="style.css`)
	b.Must(os.WriteFile(filepath.Join(folder, name+".html"), []byte(page), 0o644))
}

func (b *browser) shown(path string) string {
	b.T.Helper()
	p := b.open(path)
	if p.Status != http.StatusOK {
		b.T.Fatalf("%s answers %d: %s", path, p.Status, p.text())
	}
	return p.text()
}

func (b *browser) submit(p page_, button string, values ...string) page_ {
	b.T.Helper()
	action, fields, err := p.form(button)
	if err != nil {
		b.T.Fatalf("%s: %v\n%s", p.Path, err, p.text())
	}
	for i := 0; i+1 < len(values); i += 2 {
		if values[i+1] == "" {
			fields.Del(values[i])
		} else if _, there := fields[values[i]]; !there && !strings.Contains(p.Body, `name="`+values[i]+`"`) {
			b.T.Fatalf("the form %q of %s has no field %q", button, p.Path, values[i])
		} else {
			fields.Set(values[i], values[i+1])
		}
	}
	return b.follow(b.send(http.MethodPost, action, fields))
}

var (
	scripts   = regexp.MustCompile(`(?s)<style.*?</style>|<[^>]*>`)
	blanks    = regexp.MustCompile(`\s+`)
	formTag   = regexp.MustCompile(`(?s)<form([^>]*)>(.*?)</form>`)
	buttonTag = regexp.MustCompile(`(?s)<button([^>]*)>(.*?)</button>`)
	inputTag  = regexp.MustCompile(`<input([^>]*)>`)
	areaTag   = regexp.MustCompile(`(?s)<textarea([^>]*)>\n?(.*?)</textarea>`)
	selectTag = regexp.MustCompile(`(?s)<select([^>]*)>(.*?)</select>`)
	optionTag = regexp.MustCompile(`(?s)<option([^>]*)>(.*?)</option>`)
	attribute = regexp.MustCompile(`([a-z-]+)(?:="([^"]*)")?`)
)

func text(markup string) string {
	return strings.TrimSpace(blanks.ReplaceAllString(html.UnescapeString(scripts.ReplaceAllString(markup, " ")), " "))
}

func (p page_) text() string { return text(p.Body) }

func attributes(tag string) map[string]string {
	out := map[string]string{}
	for _, m := range attribute.FindAllStringSubmatch(tag, -1) {
		out[m[1]] = html.UnescapeString(m[2])
	}
	return out
}

func (p page_) form(button string) (string, url.Values, error) {
	for _, f := range formTag.FindAllStringSubmatch(p.Body, -1) {
		for _, b := range buttonTag.FindAllStringSubmatch(f[2], -1) {
			if text(b[2]) != button {
				continue
			}
			values := url.Values{}
			own := attributes(b[1])
			maps.Copy(values, fields(f[2]))
			if own["name"] != "" {
				values.Set(own["name"], own["value"])
			}
			return attributes(f[1])["action"], values, nil
		}
	}
	return "", nil, errors.New("there is no form with the button " + button)
}

func fields(form string) url.Values {
	out := url.Values{}
	if strings.Contains(form, "<fieldset disabled>") {
		return out
	}
	for _, m := range inputTag.FindAllStringSubmatch(form, -1) {
		a := attributes(m[1])
		_, checked := a["checked"]
		if _, off := a["disabled"]; !off && (checked || a["type"] != "checkbox" && a["type"] != "radio") {
			out.Add(a["name"], a["value"])
		}
	}
	for _, m := range areaTag.FindAllStringSubmatch(form, -1) {
		out.Set(attributes(m[1])["name"], strings.ReplaceAll(strings.ReplaceAll(html.UnescapeString(m[2]), "\r\n", "\n"), "\n", "\r\n"))
	}
	for _, m := range selectTag.FindAllStringSubmatch(form, -1) {
		name := attributes(m[1])["name"]
		for i, o := range optionTag.FindAllStringSubmatch(m[2], -1) {
			a := attributes(o[1])
			value, given := a["value"]
			if !given {
				value = text(o[2])
			}
			if _, chosen := a["selected"]; chosen || i == 0 {
				out.Set(name, value)
			}
		}
	}
	return out
}

func has(t *testing.T, where, all string, wanted ...string) {
	t.Helper()
	for _, w := range wanted {
		if !strings.Contains(all, w) {
			t.Errorf("%s does not say %q:\n%s", where, w, all)
		}
	}
}

func lacks(t *testing.T, where, all string, unwanted ...string) {
	t.Helper()
	for _, w := range unwanted {
		if strings.Contains(all, w) {
			t.Errorf("%s says %q:\n%s", where, w, all)
		}
	}
}
