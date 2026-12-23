package ui

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/internal/spec"
)

func TestWithoutAnAccountNothingIsShownOrChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-1")
	s := open(t)
	b := s.visitor()
	free := map[string]bool{"/login": true, "/login/oidc": true, "/login/oidc/callback": true, "/slack/oauth/callback": true}
	fill := strings.NewReplacer("{team}", team, "{channel}", "C0E2EC0001", "{id}", "1", "{$}", "")
	for _, r := range s.UI.routes {
		method, path, found := strings.Cut(r.pattern, " ")
		if !found {
			method, path = "GET", "/nothing"
		}
		if (r.who == anybody) != free[path] {
			t.Errorf("%s is open to anybody: %v", r.pattern, r.who == anybody)
		}
		if free[path] {
			continue
		}
		path = fill.Replace(path)
		p := b.send(method, path, url.Values{"enabled": {"true"}})
		if to := p.Header.Get("Location"); method == "GET" && (p.Status != http.StatusSeeOther || !strings.HasPrefix(to, "/login")) || method != "GET" && p.Status != http.StatusUnauthorized {
			t.Errorf("%s answers a stranger with %d %s", r.pattern, p.Status, to)
		}
	}
	p := b.open(alerts + "/tools?from=slack")
	if p = b.submit(p, "Sign in", "name", boss, "password", password); p.Path != alerts+"/tools?from=slack" || p.Status != http.StatusOK {
		t.Errorf("after signing in the page is %s (%d)", p.Path, p.Status)
	}
	for _, elsewhere := range []string{"https://example.org/", "//example.org/", `/\example.org`, "example.org", "/%0d%0a//example.org"} {
		b := s.visitor()
		p := b.open("/login?next=" + url.QueryEscape(elsewhere))
		_, form, err := p.form("Sign in")
		s.Must(err)
		form.Set("name", boss)
		form.Set("password", password)
		to := b.send(http.MethodPost, "/login", form).Header.Get("Location")
		if u, err := url.Parse(to); err != nil || u.Host != "" || !strings.HasPrefix(to, "/") || strings.HasPrefix(to, "//") || strings.HasPrefix(to, `/\`) {
			t.Errorf("signing in with next=%s leads to %s", elsewhere, to)
		}
	}
}

func TestSigningInWithAPassword(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-2", "UIX-34")
	s := open(t)
	b := s.visitor()
	said := map[string]bool{}
	for _, given := range [][2]string{{boss, "another long password"}, {"nobody", password}} {
		p := b.submit(b.open("/login"), "Sign in", "name", given[0], "password", given[1])
		if p.Status != http.StatusUnauthorized {
			t.Errorf("%v: %d", given, p.Status)
		}
		has(t, "the form", p.Body, `value="`+given[0]+`"`)
		lacks(t, "the form", p.Body, given[1])
		said[strings.ReplaceAll(p.text(), given[0], "")] = true
	}
	if len(said) != 1 {
		t.Errorf("a wrong password and an unknown name are told apart: %v", said)
	}
	in := s.signedIn(boss)
	has(t, "the overview", in.shown("/"), "Overview", boss)
	if p := in.submit(in.open("/"), "Sign out"); !strings.HasPrefix(p.Path, "/login") || !strings.Contains(p.text(), "You are signed out.") {
		t.Errorf("signing out shows %s: %s", p.Path, p.text())
	}
	if p := in.open("/audit"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("after signing out %s is shown", p.Path)
	}
}

func (b *browser) signInWithProvider(claims map[string]any) page_ {
	b.T.Helper()
	b.Person.Person(claims)
	start := b.send(http.MethodGet, "/login/oidc?next="+url.QueryEscape("/audit"), nil)
	return b.follow(b.send(http.MethodGet, b.returned(start.Header.Get("Location")), nil))
}

func (b *browser) returned(address string) string {
	b.T.Helper()
	client := *b.UI.SingleSignOn.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Get(address)
	b.Must(err)
	res.Body.Close()
	back, err := res.Location()
	b.Must(err)
	return back.RequestURI()
}

func colleague(more ...string) map[string]any {
	out := map[string]any{"email": "colleague@example.com", "email_verified": true}
	for i := 0; i+1 < len(more); i += 2 {
		out[more[i]] = more[i+1]
	}
	return out
}

func TestSingleSignOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-3", "UIX-4")
	s := open(t)
	b := s.visitor()
	has(t, "the sign-in page", b.open("/login").Body, `href="/login/oidc?next=`)
	if p := b.signInWithProvider(colleague()); p.Path != "/audit" || p.Status != http.StatusOK {
		t.Fatalf("single sign-on ends at %s (%d): %s", p.Path, p.Status, p.text())
	}
	has(t, "the account", b.shown("/account"), "colleague@example.com", "Member", "Single sign-on")
	lacks(t, "the account", b.shown("/account"), "Current password")

	for what, claims := range map[string]map[string]any{
		"another domain": colleague("email", "colleague@example.org"),
		"not verified":   {"email": "colleague@example.com"},
	} {
		p := s.visitor().signInWithProvider(claims)
		if p.Status != http.StatusUnauthorized {
			t.Errorf("%s: %d", what, p.Status)
		}
		has(t, what, p.text(), "Single sign-on failed. Try again, or ask an administrator.")
		lacks(t, what, p.text(), "example.org", "verified", "domain")
	}
	has(t, "the log", s.log.String(), "no allowed domain", "not verified")

	mine, other := s.visitor(), s.visitor()
	s.Person.Person(colleague())
	back := mine.returned(mine.send(http.MethodGet, "/login/oidc", nil).Header.Get("Location"))
	if p := other.open(back); p.Status != http.StatusUnauthorized {
		t.Errorf("an answer for another browser signs in: %d %s", p.Status, p.Path)
	}
	if p := mine.open(strings.Replace(back, "state=", "state=x", 1)); p.Status != http.StatusUnauthorized {
		t.Errorf("an answer with another state signs in: %d", p.Status)
	}
	if p := mine.open(back); p.Status != http.StatusUnauthorized {
		t.Errorf("an answer counts after a refused one: %d", p.Status)
	}
}

func TestAnAttemptToSignInEnds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-39")
	s := open(t)
	b := s.visitor()
	s.Person.Person(colleague())
	back := b.returned(b.send(http.MethodGet, "/login/oidc", nil).Header.Get("Location"))
	s.Clock.Advance(attemptLasts + time.Second)
	if p := b.open(back); p.Status != http.StatusUnauthorized {
		t.Errorf("after ten minutes: %d", p.Status)
	}
	s.Clock.Advance(-attemptLasts)
	back = b.returned(b.send(http.MethodGet, "/login/oidc", nil).Header.Get("Location"))
	in := b.send(http.MethodGet, back, nil)
	for _, cookie := range in.Header.Values("Set-Cookie") {
		if strings.HasPrefix(cookie, sessionCookie) {
			has(t, "the cookie", cookie, "; Path=/", "; Max-Age=43200", "; HttpOnly", "; Secure", "; SameSite=Lax")
			return
		}
	}
	t.Errorf("signing in in time sets no session: %d", in.Status)
}

func TestAWayInThatWasTurnedOffEndsItsSessions(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-5")
	s := open(t)
	known, single := s.signedIn(boss), s.visitor()
	single.signInWithProvider(colleague())
	inside := func(b *browser) bool { return b.open("/audit").Path == "/audit" }
	if !inside(known) || !inside(single) {
		t.Fatal("nobody is signed in")
	}
	domains := s.UI.SingleSignOn.Domains
	s.UI.SingleSignOn.Domains = []string{"example.org"}
	if inside(single) {
		t.Error("the domain was removed, and the session lives on")
	}
	s.UI.SingleSignOn.Domains = domains
	if inside(single) {
		t.Error("the session comes back with the domain")
	}
	s.UI.Passwords = false
	if inside(known) {
		t.Error("passwords are off, and the session lives on")
	}
	b := s.visitor()
	p := b.open("/login")
	lacks(t, "the sign-in page", p.Body, `name="password"`)
	if p := b.send(http.MethodPost, "/login", url.Values{"name": {boss}, "password": {password}}); p.Status != http.StatusForbidden {
		t.Errorf("a password still signs in: %d", p.Status)
	}
	s.UI.Passwords, s.UI.SingleSignOn = true, nil
	lacks(t, "the sign-in page", b.open("/login").Body, "/login/oidc")
	if p := b.open("/login/oidc"); p.Status != http.StatusNotFound {
		t.Errorf("single sign-on is off and answers %d", p.Status)
	}
}

func TestSigningOutEverywhereAndANewPassword(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-6", "UIX-12")
	s := open(t)
	here, there := s.signedIn(worker), s.signedIn(worker)
	if p := here.submit(here.open("/account"), "Sign out everywhere"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("signing out everywhere shows %s", p.Path)
	}
	if p := there.open("/account"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("the other browser still sees %s", p.Path)
	}
	here, there = s.signedIn(worker), s.signedIn(worker)
	if p := here.submit(here.open("/account"), "Change password", "current", "a wrong one, sadly", "password", "a new long password"); p.Status != http.StatusBadRequest || !strings.Contains(p.text(), "The current password is wrong.") {
		t.Errorf("a wrong current password: %d %s", p.Status, p.text())
	}
	p := here.submit(here.open("/account"), "Change password", "current", password, "password", "a new long password")
	has(t, "the sign-in page", p.text(), "Your password is changed. Sign in with the new one.")
	if p := there.open("/account"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("the other browser still sees %s", p.Path)
	}
	if p := here.submit(here.open("/login"), "Sign in", "name", worker, "password", "a new long password"); p.Path != "/" {
		t.Errorf("the new password shows %s", p.Path)
	}
}
