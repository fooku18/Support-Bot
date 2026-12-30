package ui

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/accounts"
	"lumi/internal/llm"
	"lumi/internal/oidc"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
	"lumi/internal/usage"
)

type Config struct {
	Settings     *settings.Store
	Accounts     *accounts.Store
	Guard        *access.Guard
	Toolbox      *tool.Toolbox
	Models       *llm.Catalog
	Usage        *usage.Store
	Slack        *slacktransport.Transport
	People       *slackapi.People
	SlackApp     SlackApp
	SingleSignOn *oidc.Provider
	Passwords    bool
	PublicURL    string
	Log          *slog.Logger
	Now          func() time.Time
}

type UI struct {
	Config
	mux       *http.ServeMux
	foreign   *http.CrossOriginProtection
	routes    []route
	calls     []string
	menu      []entry
	cards     map[string][]card
	directory *directory
}

type role int

const (
	anybody role = iota
	member
	admin
)

type route struct {
	pattern string
	who     role
}

func New(c Config) *UI {
	u := &UI{Config: c, mux: http.NewServeMux(), foreign: http.NewCrossOriginProtection(), cards: map[string][]card{}, directory: newDirectory(c.Guard, c.Now)}
	u.foreign.AddTrustedOrigin(c.PublicURL)
	u.addSignIn()
	u.addOverview()
	u.addWorkspaces()
	u.addInstallation()
	u.addChannels()
	u.addDirect()
	u.addChannel()
	u.addTriggers()
	u.addConnections()
	u.addServers()
	u.addServersAPI()
	u.addSkills()
	u.addDefaults()
	u.addTrustedBots()
	u.addBudgets()
	u.addAnalytics()
	u.addAudit()
	u.addAccounts()
	u.addTokens()
	u.addAPI()
	u.on("/", member, func(*visit) error { return errMissing })
	return u
}

const (
	largestRequest = 256 << 10
	longestRequest = 45 * time.Second
	policy         = "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
)

func (u *UI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	for name, value := range map[string]string{
		"Content-Security-Policy": policy, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Cache-Control": "no-store",
	} {
		w.Header().Set(name, value)
	}
	v := &visit{UI: u, Request: r, w: w}
	if r.TLS == nil && r.Header.Get("X-Forwarded-Proto") != "https" {
		v.fail(&refusal{http.StatusForbidden, "This address works over HTTPS only."})
		return
	}
	if err := u.foreign.Check(r); err != nil {
		v.fail(&refusal{http.StatusForbidden, "This request came from another website, so nothing was changed."})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), longestRequest)
	defer cancel()
	r = r.WithContext(ctx)
	r.Body = http.MaxBytesReader(w, r.Body, largestRequest)
	u.mux.ServeHTTP(w, r)
}

func (u *UI) on(pattern string, who role, do func(*visit) error) {
	u.routes = append(u.routes, route{pattern, who})
	u.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) { u.visited(w, r, who, do) })
}

func (u *UI) visited(w http.ResponseWriter, r *http.Request, who role, do func(*visit) error) {
	v := &visit{UI: u, Request: r, w: w}
	err := v.enter(who)
	if err == nil {
		err = do(v)
	}
	if err != nil {
		v.fail(err)
	}
}

type entry struct {
	place string
	who   role
	link
}

type link struct {
	Title, Path, Icon string
	Current           bool
}

const (
	everywhere     = "Settings"
	administration = "Administration"
	ofWorkspace    = "workspace"
	ofChannel      = "channel"
)

func (u *UI) link(place string, who role, title, path, icon string) {
	u.menu = append(u.menu, entry{place, who, link{Title: title, Path: path, Icon: icon}})
}

func (v *visit) links(place string, parts ...string) []link {
	var out []link
	fill := strings.NewReplacer(parts...)
	for _, e := range v.menu {
		if e.place != place || e.who == admin && !v.Session.Admin {
			continue
		}
		l := e.link
		l.Path = fill.Replace(l.Path)
		inside := strings.HasPrefix(v.URL.Path, l.Path+"/") && l.Path != workspaces
		l.Current = v.URL.Path == l.Path || inside
		out = append(out, l)
	}
	return out
}

func inWorkspace(team string) []string { return []string{"{team}", url.PathEscape(team)} }
