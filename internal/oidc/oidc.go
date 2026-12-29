package oidc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	google        = "https://accounts.google.com"
	oneRequest    = 10 * time.Second
	clocksDiffer  = 30 * time.Second
	longestAnswer = 1 << 20
)

type Provider struct {
	Issuer       string
	ClientID     string
	ClientSecret string
	Domains      []string
	Callback     string
	HTTP         *http.Client
	Now          func() time.Time

	mu    sync.Mutex
	known *endpoints
}

type endpoints struct {
	Issuer    string `json:"issuer"`
	Authorize string `json:"authorization_endpoint"`
	Token     string `json:"token_endpoint"`
}

type Attempt struct {
	State, Nonce, Verifier string
}

func (p *Provider) Allows(email string) bool {
	at := strings.LastIndex(email, "@")
	return at > 0 && slices.Contains(p.Domains, strings.ToLower(email[at+1:]))
}

func (p *Provider) Start(ctx context.Context) (string, Attempt, error) {
	at, err := p.discover(ctx)
	if err != nil {
		return "", Attempt{}, err
	}
	a := Attempt{State: rand.Text(), Nonce: rand.Text(), Verifier: rand.Text() + rand.Text()}
	challenge := sha256.Sum256([]byte(a.Verifier))
	address, err := url.Parse(at.Authorize)
	if err != nil {
		return "", Attempt{}, err
	}
	query := address.Query()
	for name, value := range map[string]string{
		"response_type": "code", "client_id": p.ClientID, "redirect_uri": p.Callback, "scope": "openid email",
		"state": a.State, "nonce": a.Nonce, "code_challenge": base64.RawURLEncoding.EncodeToString(challenge[:]), "code_challenge_method": "S256",
	} {
		query.Set(name, value)
	}
	address.RawQuery = query.Encode()
	return address.String(), a, nil
}

func (p *Provider) Finish(ctx context.Context, a Attempt, code string) (string, error) {
	at, err := p.discover(ctx)
	if err != nil {
		return "", err
	}
	form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {p.Callback}, "code_verifier": {a.Verifier}}
	req, err := http.NewRequest(http.MethodPost, at.Token, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth(url.QueryEscape(p.ClientID), url.QueryEscape(p.ClientSecret))
	var answer struct {
		IDToken string `json:"id_token"`
	}
	if err := p.fetch(ctx, req, &answer); err != nil {
		return "", fmt.Errorf("the token endpoint: %w", err)
	}
	return p.identity(answer.IDToken, a.Nonce)
}

type claims struct {
	Issuer   string   `json:"iss"`
	Audience audience `json:"aud"`
	Party    string   `json:"azp"`
	Expires  float64  `json:"exp"`
	Nonce    string   `json:"nonce"`
	Email    string   `json:"email"`
	Verified any      `json:"email_verified"`
	Hosted   string   `json:"hd"`
}

type audience []string

func (a *audience) UnmarshalJSON(raw []byte) error {
	var one string
	if json.Unmarshal(raw, &one) == nil {
		*a = audience{one}
		return nil
	}
	return json.Unmarshal(raw, (*[]string)(a))
}

var address = regexp.MustCompile(`^[^\s@\pC]{1,128}@[a-z0-9.-]{1,120}$`)

func (p *Provider) identity(token, nonce string) (string, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errors.New("the provider returned no ID token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	var c claims
	if err != nil || json.Unmarshal(raw, &c) != nil {
		return "", errors.New("the ID token cannot be read")
	}
	email := strings.ToLower(c.Email)
	switch {
	case c.Issuer != p.Issuer:
		return "", errors.New("the ID token is from another issuer")
	case !slices.Contains(c.Audience, p.ClientID), (len(c.Audience) > 1 || c.Party != "") && c.Party != p.ClientID:
		return "", errors.New("the ID token is for another client")
	case p.Now().Add(-clocksDiffer).After(time.Unix(int64(c.Expires), 0)):
		return "", errors.New("the ID token has run out")
	case c.Nonce != nonce:
		return "", errors.New("the ID token answers another sign-in")
	case c.Verified != true:
		return "", errors.New("the e-mail address is not verified")
	case !address.MatchString(email) || !p.Allows(email):
		return "", errors.New("the e-mail address belongs to no allowed domain")
	case (c.Hosted != "" || c.Issuer == google) && !slices.Contains(p.Domains, strings.ToLower(c.Hosted)):
		return "", errors.New("the account is not managed by an allowed domain")
	}
	return email, nil
}

func (p *Provider) discover(ctx context.Context) (*endpoints, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.known != nil {
		return p.known, nil
	}
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(p.Issuer, "/")+"/.well-known/openid-configuration", nil)
	if err != nil {
		return nil, err
	}
	var at endpoints
	if err := p.fetch(ctx, req, &at); err != nil {
		return nil, fmt.Errorf("the configuration of the provider: %w", err)
	}
	if at.Issuer != p.Issuer {
		return nil, errors.New("the configuration of the provider names another issuer")
	}
	for _, address := range []string{at.Authorize, at.Token} {
		if u, err := url.Parse(address); err != nil || u.Scheme != "https" || u.Host == "" {
			return nil, errors.New("the configuration of the provider lacks an https address")
		}
	}
	p.known = &at
	return p.known, nil
}

func (p *Provider) fetch(ctx context.Context, req *http.Request, into any) error {
	ctx, cancel := context.WithTimeout(ctx, oneRequest)
	defer cancel()
	client := *p.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req.WithContext(ctx))
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("it answered %d", res.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, longestAnswer)).Decode(into); err != nil {
		return errors.New("it did not answer with JSON")
	}
	return nil
}
