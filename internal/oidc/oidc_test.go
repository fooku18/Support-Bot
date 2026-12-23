package oidc_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakeoidc"
	"lumi/internal/oidc"
	"lumi/internal/spec"
)

func provider(t *testing.T, issuer string, handler http.Handler) *oidc.Provider {
	return &oidc.Provider{
		Issuer: issuer, ClientID: fakeoidc.ClientID, ClientSecret: fakeoidc.ClientSecret, Domains: []string{"example.com"},
		Callback: "https://lumi.example.com/login/oidc/callback", HTTP: fakehost.New(t, handler), Now: time.Now,
	}
}

func browse(t *testing.T, p *oidc.Provider, address string) url.Values {
	t.Helper()
	client := *p.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	back, err := res.Location()
	if err != nil {
		t.Fatal(err)
	}
	return back.Query()
}

func TestWhoMaySignIn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-3", "UIX-4")
	verified := func(email string, more map[string]any) map[string]any {
		out := map[string]any{"email": email, "email_verified": true}
		for k, v := range more {
			out[k] = v
		}
		return out
	}
	const colleague = "colleague@example.com"
	const google = "https://accounts.google.com"
	for what, c := range map[string]struct {
		issuer string
		claims map[string]any
		email  string
		reason string
	}{
		"a colleague":                {claims: verified("Colleague@Example.com", nil), email: colleague},
		"several audiences":          {claims: verified(colleague, map[string]any{"aud": []string{"other", fakeoidc.ClientID}, "azp": fakeoidc.ClientID}), email: colleague},
		"not verified":               {claims: map[string]any{"email": colleague}, reason: "not verified"},
		"verified by a word":         {claims: map[string]any{"email": colleague, "email_verified": "true"}, reason: "not verified"},
		"another domain":             {claims: verified("somebody@example.org", nil), reason: "no allowed domain"},
		"a subdomain":                {claims: verified("somebody@mail.example.com", nil), reason: "no allowed domain"},
		"two domains":                {claims: verified("somebody@example.org@example.com", nil), reason: "no allowed domain"},
		"no address":                 {claims: map[string]any{"email_verified": true}, reason: "no allowed domain"},
		"managed elsewhere":          {claims: verified(colleague, map[string]any{"hd": "example.org"}), reason: "not managed"},
		"Google, managed":            {issuer: google, claims: verified(colleague, map[string]any{"hd": "example.com"}), email: colleague},
		"Google, a personal account": {issuer: google, claims: verified(colleague, nil), reason: "not managed"},
		"another issuer":             {claims: verified(colleague, map[string]any{"iss": "https://other.example.com"}), reason: "another issuer"},
		"another client":             {claims: verified(colleague, map[string]any{"aud": "other"}), reason: "another client"},
		"for another party":          {claims: verified(colleague, map[string]any{"azp": "other"}), reason: "another client"},
		"run out":                    {claims: verified(colleague, map[string]any{"exp": time.Now().Unix() - 60}), reason: "run out"},
		"another sign-in":            {claims: verified(colleague, map[string]any{"nonce": "other"}), reason: "another sign-in"},
	} {
		t.Run(what, func(t *testing.T) {
			fake := fakeoidc.New()
			if c.issuer != "" {
				fake.Issuer = c.issuer
			}
			fake.Person(c.claims)
			p := provider(t, fake.Issuer, fake)
			address, attempt, err := p.Start(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			back := browse(t, p, address)
			if back.Get("state") != attempt.State || attempt.State == "" {
				t.Fatalf("the state %q came back as %q", attempt.State, back.Get("state"))
			}
			email, err := p.Finish(t.Context(), attempt, back.Get("code"))
			if c.reason == "" && (err != nil || email != c.email) {
				t.Errorf("signed in as %q: %v", email, err)
			}
			if c.reason != "" && (err == nil || !strings.Contains(err.Error(), c.reason) || strings.Contains(err.Error(), "@")) {
				t.Errorf("signed in as %q: %v", email, err)
			}
			if _, err := p.Finish(t.Context(), attempt, back.Get("code")); err == nil {
				t.Error("a code works twice")
			}
		})
	}
}

func TestTheCodeOfAnotherBrowserIsWorthless(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-4")
	fake := fakeoidc.New()
	fake.Person(map[string]any{"email": "colleague@example.com", "email_verified": true})
	p := provider(t, fake.Issuer, fake)
	address, _, err := p.Start(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	_, mine, err := p.Start(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if email, err := p.Finish(t.Context(), mine, browse(t, p, address).Get("code")); err == nil {
		t.Errorf("signed in as %q with the code of another attempt", email)
	}
}

func TestAProviderThatCannotBeUsedIsAskedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-4")
	var answer any
	p := provider(t, fakeoidc.Issuer, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if answer == nil {
			http.Redirect(w, r, "https://other.example.com", http.StatusFound)
			return
		}
		json.NewEncoder(w).Encode(answer)
	}))
	good := map[string]string{"issuer": fakeoidc.Issuer, "authorization_endpoint": fakeoidc.Issuer + "/a", "token_endpoint": fakeoidc.Issuer + "/t"}
	for what, a := range map[string]any{
		"a redirect": nil, "no JSON object": "nothing", "another issuer": map[string]string{"issuer": "https://other.example.com"},
		"no encryption": map[string]string{"issuer": fakeoidc.Issuer, "authorization_endpoint": fakeoidc.Issuer + "/a", "token_endpoint": "http://login.example.com/t"},
	} {
		answer = a
		if address, _, err := p.Start(t.Context()); err == nil {
			t.Errorf("%s: leads to %s", what, address)
		}
	}
	answer = good
	if _, _, err := p.Start(t.Context()); err != nil {
		t.Errorf("after the provider works again: %v", err)
	}
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := p.Finish(ended, oidc.Attempt{}, "code"); err == nil {
		t.Error("an ended request signs in")
	}
}
