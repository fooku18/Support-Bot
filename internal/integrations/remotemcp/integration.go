package remotemcp

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"

	"lumi/internal/mcp"
	"lumi/internal/netguard"
	"lumi/internal/rest"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	longestAddress = 2048
	longestSecret  = 1024
	aboutSlug      = "The assistant names the server by it."
	moving         = "A new endpoint needs the token or the client secret again. It clears the tool permissions, the texts and the list of tools."
	forClients     = "Only for a server with client credentials (OAuth 2.0): give the token URL, the client ID and the client secret, and no bearer token."
	oneWayIn       = "a server signs in either with a bearer token, or with a token URL, a client ID and a client secret, and keeps the way it was added with"
	place          = "an address such as https://example.org/mcp: public HTTPS on port 443, without a login, a query or a fragment"
)

var form = []settings.Field{
	{Name: "slug", Label: "Slug", Must: "1 to 63 lower-case letters, digits and hyphens, beginning with a letter", Like: `^[a-z][a-z0-9-]{0,62}$`, Fixed: true, Hint: aboutSlug},
	{Name: "endpoint", Label: "Endpoint", Must: place, Like: `^https://[!-~]+$`, Renews: true, Hint: moving},
	{Name: "tokenUrl", Label: "Token URL", Must: place, Like: `^https://[!-~]+$`, Renews: true, Optional: true, Hint: forClients},
	{Name: "clientId", Label: "Client ID", Must: "1 to 512 printable characters without spaces", Like: `^[!-~]{1,512}$`, Renews: true, Optional: true},
	{Name: "token", Label: "Bearer token", Must: "16 or more letters, digits and . _ ~ + / -", Like: `^[A-Za-z0-9._~+/-]{16,}=*$`, Secret: true, Optional: true},
	{Name: "clientSecret", Label: "Client secret", Must: "16 to 1024 printable characters without spaces", Like: `^[!-~]{16,}$`, Secret: true, Optional: true},
}

type options struct {
	Slug     string `json:"slug"`
	Endpoint string `json:"endpoint"`
	TokenURL string `json:"tokenUrl"`
	ClientID string `json:"clientId"`
}

type remote struct {
	store *settings.Store
	web   *http.Client
	log   *slog.Logger
	kept  tool.Kept[*mcp.Server]
}

func Integration(store *settings.Store, web *http.Client, log *slog.Logger) tool.Integration {
	m := &remote{store: store, web: web, log: log}
	return tool.Integration{
		Kind: settings.Kind{
			Name: settings.Remote, Title: "MCP server", Fields: form, Check: check,
			About: "Calls read tools of a remote server that speaks the Model Context Protocol.", Ask: "What can you look up on the MCP servers here?",
		},
		Together: m.together,
		Probe:    m.probe,
	}
}

func check(given map[string]any, credential settings.Credential) error {
	text := func(name string) string {
		value, _ := given[name].(string)
		return value
	}
	bearer, client := credential["token"] != "", credential["clientSecret"] != ""
	if bearer == client || client != (text("tokenUrl") != "") || client != (text("clientId") != "") {
		return errors.New(oneWayIn)
	}
	endpoint, ok := address(text("endpoint"))
	if !ok {
		return errors.New("the endpoint must be " + place)
	}
	if !client {
		return nil
	}
	if len(credential["clientSecret"]) > longestSecret {
		return fmt.Errorf("the client secret must have at most %d characters", longestSecret)
	}
	token, ok := address(text("tokenUrl"))
	if !ok {
		return errors.New("the token URL must be " + place)
	}
	if !strings.EqualFold(token.Hostname(), endpoint.Hostname()) {
		return errors.New("the token URL must have the host of the endpoint, because the secret is sent there")
	}
	return nil
}

func address(given string) (*url.URL, bool) {
	u, err := url.Parse(given)
	if err != nil || len(given) > longestAddress || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Port() != "" && u.Port() != "443" {
		return nil, false
	}
	host, named := netguard.Name(u.Hostname())
	return u, named && strings.EqualFold(host, u.Hostname()) && !netguard.Local(host)
}

func (m *remote) connect(c settings.Connection, credential settings.Credential) (*mcp.Server, options, error) {
	var o options
	if err := c.Read(&o); err != nil {
		return nil, o, err
	}
	if len(credential) == 0 {
		return nil, o, tool.Refused("Signing in failed: the token or the client secret is missing. Enter it again.")
	}
	return m.kept.For(c, func() *mcp.Server {
		s := &mcp.Server{HTTP: m.web, Name: "The MCP server " + o.Slug, URL: o.Endpoint}
		if token := credential["token"]; token != "" {
			s.Token = func(context.Context) (string, error) { return token, nil }
			return s
		}
		signIn := &mcp.Credentials{HTTP: m.web, URL: o.TokenURL, ID: o.ClientID, Secret: credential["clientSecret"]}
		s.Token, s.Refused = signIn.Token, signIn.Refused
		return s
	}), o, nil
}

func (m *remote) probe(ctx context.Context, c settings.Connection, credential settings.Credential) error {
	s, _, err := m.connect(c, credential)
	if err != nil {
		return err
	}
	tools, err := s.Tools(ctx)
	if err == nil {
		return m.store.ListTools(ctx, c, classified(tools))
	}
	known, unread := m.store.Server(context.WithoutCancel(ctx), c)
	if unread != nil {
		return unread
	}
	what, final := failed(err)
	if final || !known.Listed {
		return tool.Refused("%s", what)
	}
	return errors.New(what)
}

func failed(err error) (what string, final bool) {
	stage := "The list of tools failed"
	if mcp.Unsent(err) {
		stage = "The session did not start"
	}
	status := rest.Status(err)
	outside, dialled := errors.AsType[*netguard.Error](err)
	_, untrusted := errors.AsType[*tls.CertificateVerificationError](err)
	switch {
	case dialled && outside.Reason == netguard.Unresolved:
		stage = "DNS failed"
	case dialled:
		stage, final = "The address failed", outside.Reason != netguard.Unreachable && outside.Reason != netguard.Slow
	case untrusted:
		stage, final = "TLS failed", true
	case errors.Is(err, mcp.ErrSignIn), status == http.StatusUnauthorized, status == http.StatusForbidden:
		stage, final = "Signing in failed", true
	case errors.Is(err, mcp.ErrNoToken):
		stage = "Signing in failed"
	case status == http.StatusBadRequest, status == http.StatusNotFound, errors.Is(err, mcp.ErrVersion):
		final = true
	}
	return stage + ": " + err.Error(), final
}
