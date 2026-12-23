package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"lumi/internal/accounts"
	"lumi/internal/db"
	"lumi/internal/oidc"
	"lumi/internal/trigger"
	"lumi/internal/ui"
)

type Pages struct {
	URL           string
	Issuer        string
	ClientID      string
	ClientSecret  string
	Domains       string
	PasswordLogin string
	SlackID       string
	SlackSecret   string
}

var domain = regexp.MustCompile(`^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$`)

func origin(address string) bool {
	u, err := url.Parse(address)
	return err == nil && u.Scheme == "https" && u.Host != "" && address == "https://"+u.Host
}

func (p *Pages) problems() []error {
	var out []error
	wrong := func(text string) { out = append(out, errors.New(text)) }
	p.URL = strings.TrimSuffix(p.URL, "/")
	if p.URL != "" && !origin(p.URL) {
		wrong("ADMIN_PUBLIC_URL must be the address of this server, such as https://lumi.example.com, without a path")
	}
	single := []string{p.Issuer, p.ClientID, p.ClientSecret, p.Domains}
	if slices.Contains(single, "") && strings.Join(single, "") != "" {
		wrong("ADMIN_OIDC_ISSUER, ADMIN_OIDC_CLIENT_ID, ADMIN_OIDC_CLIENT_SECRET and ADMIN_OIDC_EMAIL_DOMAINS belong together: set all, or none")
	}
	if p.Issuer != "" && !strings.HasPrefix(p.Issuer, "https://") {
		wrong("ADMIN_OIDC_ISSUER must be an https address")
	}
	if all := p.domains(); p.Domains != "" && (len(all) == 0 || slices.ContainsFunc(all, func(d string) bool { return !domain.MatchString(d) })) {
		wrong("ADMIN_OIDC_EMAIL_DOMAINS must be domains such as example.com, separated by commas")
	}
	switch {
	case p.PasswordLogin != "true" && p.PasswordLogin != "false":
		wrong("ADMIN_PASSWORD_LOGIN must be true or false")
	case p.PasswordLogin == "false" && p.Issuer == "":
		wrong("ADMIN_PASSWORD_LOGIN=false leaves no way to sign in without ADMIN_OIDC_ISSUER")
	}
	if (p.SlackID == "") != (p.SlackSecret == "") {
		wrong("SLACK_CLIENT_ID and SLACK_CLIENT_SECRET belong together: set both, or neither")
	}
	return out
}

func (p *Pages) domains() []string {
	return strings.FieldsFunc(strings.ToLower(p.Domains), func(r rune) bool { return r == ',' || r == ' ' })
}

func (p *Pages) into(c *ui.Config) {
	c.PublicURL, c.Passwords, c.SlackApp = p.URL, p.PasswordLogin == "true", ui.SlackApp{ClientID: p.SlackID, ClientSecret: p.SlackSecret}
	if p.Issuer != "" {
		c.SingleSignOn = &oidc.Provider{
			Issuer: p.Issuer, ClientID: p.ClientID, ClientSecret: p.ClientSecret, Domains: p.domains(),
			Callback: p.URL + "/login/oidc/callback", HTTP: httpClient(), Now: c.Now,
		}
	}
}

type health struct {
	db                 *db.DB
	working, connected atomic.Bool
	slack              bool
}

func (h *health) reachable(r *http.Request) bool {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	return h.db.Ping(ctx) == nil
}

func (h *health) answer(w http.ResponseWriter, usable bool, body any) {
	w.Header().Set("Content-Type", "application/json")
	if !usable {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	json.NewEncoder(w).Encode(body)
}

func (h *health) routes(pages, hooks http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		usable := h.reachable(r)
		h.answer(w, usable, map[string]bool{"database": usable})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		usable := h.reachable(r)
		h.answer(w, usable, map[string]bool{"database": usable, "working": h.working.Load(), "slack": h.connected.Load() || !h.slack})
	})
	if pages != nil {
		mux.Handle("/", pages)
		mux.Handle(trigger.HooksUnder, hooks)
	}
	return mux
}

func listen(address string, routes http.Handler, log *slog.Logger) (stop func(), err error) {
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	server := &http.Server{
		Handler: routes, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: time.Minute, IdleTimeout: 2 * time.Minute,
		ErrorLog: slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	go server.Serve(listener)
	log.Info("listening", "address", listener.Addr().String())
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		server.Shutdown(ctx)
		server.Close()
	}, nil
}

const terminal = "terminal"

func Admin(ctx context.Context, c Config, name string) (string, error) {
	return withAccounts(ctx, c, func(a *accounts.Store) (string, error) { return a.Rescue(ctx, terminal, name) })
}

func Token(ctx context.Context, c Config, name string) (string, error) {
	return withAccounts(ctx, c, func(a *accounts.Store) (string, error) { return a.NewToken(ctx, terminal, name) })
}

func withAccounts(ctx context.Context, c Config, do func(*accounts.Store) (string, error)) (string, error) {
	d, err := db.Open(ctx, c.DatabaseURL)
	if err != nil {
		return "", err
	}
	defer d.Close()
	if err := current(ctx, d); err != nil {
		return "", err
	}
	return do(accounts.New(d, time.Now))
}

func current(ctx context.Context, d *db.DB) error {
	pending, err := d.Pending(ctx)
	if err != nil {
		return fmt.Errorf("the database does not answer: %w", err)
	}
	if len(pending) > 0 {
		return fmt.Errorf("the database lacks %s; run `lumi migrate` first", strings.Join(pending, ", "))
	}
	return nil
}
