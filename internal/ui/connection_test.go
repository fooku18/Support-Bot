package ui

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const secret = "synthetic-forge-token"

func (s *site) only() settings.Connection {
	s.T.Helper()
	all, err := s.Settings.Connections(s.T.Context(), team)
	s.Must(err)
	if len(all) != 1 {
		s.T.Fatalf("there are %d connections", len(all))
	}
	return all[0]
}

func (s *site) held(c settings.Connection) settings.Credential {
	s.T.Helper()
	credential, err := s.Settings.Open(c)
	s.Must(err)
	return credential
}

func TestTheFormOfAConnection(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-24", "UIX-34", "UIX-35")
	s := open(t)
	b := s.signedIn(boss)
	kinds := b.open(base + "/tools/new")
	has(t, "the choice", kinds.text(), "Forge Reads the forge.", "Board Reads the board.")
	has(t, "the choice", kinds.Body, `href="`+base+`/tools/new?kind=forge"`)
	p := b.open(base + "/tools/new?kind=forge")
	has(t, "the form", p.text(), "Host Must be a host such as forge.example.com.", "Projects (optional) Must be paths such as group/project.", "Token", "Second token (optional)")
	p = b.submit(p, "Add and check", "label", "My forge", "field_host", "Not a host!", "field_projects", "group/one\r\ngroup/two", "field_token", secret)
	_, shown, err := p.form("Add and check")
	s.Must(err)
	if p.Status != http.StatusBadRequest || shown.Get("label") != "My forge" || shown.Get("field_host") != "Not a host!" || shown.Get("field_projects") != "group/one\r\ngroup/two" || shown.Get("field_token") != "" {
		t.Errorf("a wrong host: %d %v", p.Status, shown)
	}
	has(t, "the page", p.text(), "Host must be a host such as forge.example.com.")
	lacks(t, "the page", p.Body, secret)

	p = b.submit(p, "Add and check", "field_host", "Forge.Example.com", "field_token", secret, "note", "Ask for the project first.")
	has(t, "the page", p.text(), "Connection added.", "Works", "A stored credential is never shown. Leave this empty to keep it.")
	lacks(t, "the page", p.Body, secret)
	if strings.Count(p.text(), "A stored credential is never shown.") != 1 {
		t.Error("the page claims a second credential")
	}
	c := s.only()
	if c.Label != "My forge" || c.Note != "Ask for the project first." || string(c.Settings) != `{"host": "forge.example.com", "projects": ["group/one", "group/two"]}` || s.held(c)["token"] != secret {
		t.Errorf("stored %+v %s", c, c.Settings)
	}
	p = b.submit(p, "Save and check", "label", "Our forge", "field_projects", "group/two")
	if c = s.only(); c.Label != "Our forge" || string(c.Settings) != `{"host": "forge.example.com", "projects": ["group/two"]}` || s.held(c)["token"] != secret {
		t.Errorf("after a change stored %+v %s", c, c.Settings)
	}
	b.submit(p, "Save and check", "field_token", "another-synthetic-token")
	if c = s.only(); s.held(c)["token"] != "another-synthetic-token" {
		t.Error("the new credential is not stored")
	}

	_, err = s.Settings.Assign(t.Context(), "test", team, rig.Channel, map[string]string{"forge": c.ID})
	s.Must(err)
	stale := p
	p = b.open(base + "/tools/" + c.ID)
	has(t, "the page", p.text(), "Used by 1 channel #alerts", "Take it out of its channels first.")
	if _, _, err := p.form("Delete"); err == nil {
		t.Error("a connection in use can be deleted")
	}
	if p = b.submit(stale, "Delete"); p.Status != http.StatusConflict || !strings.Contains(p.text(), "#alerts still uses this connection.") {
		t.Errorf("deleting a connection in use: %d %s", p.Status, p.text())
	}
	_, err = s.Settings.Assign(t.Context(), "test", team, rig.Channel, map[string]string{"forge": ""})
	s.Must(err)
	p = b.open(base + "/tools/" + c.ID)
	has(t, "the page", p.text(), "The connection and its credential are gone for good. This cannot be undone.")
	has(t, "the page", b.submit(p, "Delete").text(), "Connection deleted.", "No connection yet.")
}

func TestAConnectionIsCheckedAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-25")
	s := open(t)
	b := s.signedIn(boss)
	checks := 0
	var answer error
	s.Probe = func(ctx context.Context, _ settings.Connection, _ settings.Credential) error {
		checks++
		if until, limited := ctx.Deadline(); !limited || time.Until(until) > 20*time.Second {
			t.Errorf("the check may take until %v", until)
		}
		return answer
	}
	answer = tool.Refused("The token is not valid.")
	p := b.submit(b.open(base+"/tools/new?kind=forge"), "Add and check", "field_host", "forge.example.com", "field_token", secret)
	has(t, "a refused connection", p.text(), "Not working", "Not working: The token is not valid.")
	answer = nil
	p = b.submit(p, "Check now")
	has(t, "a working connection", p.text(), "Checked.", "Works")
	lacks(t, "a working connection", p.text(), "Not working", "Not checked")
	answer = tool.PartlyRefused("It cannot read issues.")
	p = b.submit(p, "Save and check", "label", "Another name")
	has(t, "a connection with a warning", p.text(), "Saved.", "Works partly: It cannot read issues.")
	p = b.submit(p, "Turn off")
	has(t, "a connection that is off", p.text(), "Turned off.", "Off")
	if checks != 3 {
		t.Errorf("checked %d times", checks)
	}
	answer = errors.New("connection reset: synthetic internals")
	p = b.submit(p, "Turn on")
	if checks != 4 {
		t.Errorf("turning on did not check: %d", checks)
	}
	has(t, "without an answer the page", p.text(), "Turned on. Its service gave no answer to the check, which is repeated every few minutes.")
	lacks(t, "without an answer the page", p.text(), "synthetic internals")
	p = b.submit(p, "Save and check", "field_host", "other.example.com")
	has(t, "a changed connection without an answer", p.text(), "Not checked yet", "Not checked since its last change.")
	has(t, "the log", s.log.String(), "synthetic internals")
}

func TestTheListOfConnections(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-26")
	s := open(t)
	good, bad, off := s.forge("A good one"), s.forge("The bad one"), s.forge("One turned off")
	s.forge("Fresh")
	s.Must(s.Settings.RecordCheck(t.Context(), good, ""))
	s.Must(s.Settings.RecordCheck(t.Context(), bad, "The token expired."))
	no := false
	_, err := s.Settings.SaveConnection(t.Context(), "test", team, off.ID, forge, settings.Edit{Enabled: &no})
	s.Must(err)
	_, err = s.Settings.Assign(t.Context(), "test", team, rig.Channel, map[string]string{"forge": bad.ID})
	s.Must(err)
	want := []string{
		"The bad one Forge · 1 channel The token expired. Not working",
		"Fresh Forge · 0 channels Not checked yet",
		"A good one Forge · 0 channels Works",
		"One turned off Forge · 0 channels Off",
	}
	got := s.signedIn(worker).rows(base + "/tools")
	for i := range got {
		if i < len(want) && strings.HasPrefix(got[i], want[i]) {
			got[i] = want[i]
		}
	}
	if !slices.Equal(got, want) {
		t.Errorf("the rows are %q", got)
	}
}

func TestWhatNeedsAttention(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-27")
	s := open(t)
	b := s.signedIn(worker)
	has(t, "the overview", b.shown("/"), "Nothing needs attention.", "E2E Answers in 1 of 1 channel")
	broken, off := s.forge("Broken forge"), s.forge("Forge turned off")
	bare := s.forge("Bare forge")
	_, err := s.DB.Exec(t.Context(), "update connections set credential = null where id = $1", bare.ID)
	s.Must(err)
	bare, err = s.Settings.Connection(t.Context(), team, bare.ID)
	s.Must(err)
	s.Must(s.UI.Toolbox.Check(t.Context(), bare))
	s.Must(s.Settings.RecordCheck(t.Context(), broken, "The token expired."))
	s.Must(s.Settings.RecordCheck(t.Context(), off, "The token expired, too."))
	no := false
	_, err = s.Settings.SaveConnection(t.Context(), "test", team, off.ID, forge, settings.Edit{Enabled: &no})
	s.Must(err)
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0002", Name: "partners", Members: []string{fakeslack.BotUser}})
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0003", Name: "left"})
	s.Must(rig.TurnOn(t.Context(), s.Settings, "C0E2EC0002", "partners"))
	s.Must(rig.TurnOn(t.Context(), s.Settings, "C0E2EC0003", "left"))
	s.Must(s.Settings.SeeShared(t.Context(), team, "C0E2EC0002", true))
	s.UI.directory.forget(team)
	page := b.open("/")
	has(t, "the overview", page.text(),
		"Bare forge: not working E2E · Token is missing", "Broken forge: not working E2E · The token expired.",
		"#partners waits for an administrator", "The assistant is not in #left any more", "Answers in 1 of 2 channels")
	lacks(t, "the overview", page.text(), "Nothing needs attention.", "too.", "#alerts waits")
	has(t, "the overview", page.Body, `href="`+base+"/tools/"+broken.ID+`"`, `href="`+base+`/channels/C0E2EC0002/settings"`)
}

func TestTheAuditLog(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-28")
	s := open(t)
	b := s.visitor()
	b.submit(b.open("/login"), "Sign in", "name", boss, "password", "a wrong password")
	b = s.signedIn(boss)
	b.submit(b.open(alerts+"/settings"), "Save changes", "model", "opus", "new_threads", "true")
	b.submit(b.open(base+"/tools/new?kind=board"), "Add and check", "label", "Our board")
	got := b.rows("/audit")
	for i, want := range []string{
		"tool.create Our board 20",
		"channel.settings #alerts in E2E 20",
		"admin.login boss 20",
		"admin.login.failed boss 20",
	} {
		if !strings.HasPrefix(got[i], want) {
			t.Errorf("entry %d is %q, not %q", i, got[i], want)
		}
	}
	has(t, "the change", got[1], "· boss", "model nothing → opus", "newThreads no → yes")
	one := s.planned(settings.Schedule, "Alerts", "List them.")
	b.submit(b.open(alerts+"/schedules/"+one.ID), "Save changes", "name", "Open alerts")
	got = b.rows("/audit")
	has(t, "a changed schedule", got[0], "schedule.update #alerts in E2E 20", "· boss", "instructions List them.", "name Alerts → Open alerts")
	lacks(t, "a changed schedule", got[0], "previous", "List them. →")
	for i := range 210 {
		_, err := s.Settings.SetCrossPost(t.Context(), "test", team, i%2 == 0)
		s.Must(err)
	}
	if got := b.rows("/audit"); len(got) != 200 {
		t.Errorf("the page shows %d entries", len(got))
	}
}

func TestAccountsAndTheirRoles(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-10", "UIX-29", "UIX-54")
	s := open(t)
	b, other := s.signedIn(boss), s.signedIn(worker)
	s.visitor().signInWithProvider(colleague())
	p := b.open("/admins")
	has(t, "the page", p.text(), "boss You Password · last signed in 20", "worker Password · last signed in 20", "colleague@example.com Single sign-on · last signed in 20", "Everybody from example.com who signs in with single sign-on gets a member account.")
	id := func(name string) string {
		all, err := s.Accounts.All(t.Context())
		s.Must(err)
		for _, a := range all {
			if a.Name == name {
				return strconv.FormatInt(a.ID, 10)
			}
		}
		t.Fatalf("there is no %s", name)
		return ""
	}
	lacks(t, "the page", p.Body, "/admins/"+id(boss)+"/")
	if p := other.open("/admins"); p.Status != http.StatusForbidden {
		t.Errorf("a member sees the accounts: %d", p.Status)
	}
	b.send(http.MethodPost, "/admins/"+id(worker)+"/role", url.Values{"admin": {"true"}})
	if p := other.open("/admins"); p.Status != http.StatusOK {
		t.Errorf("the new administrator sees %d", p.Status)
	}
	b.send(http.MethodPost, "/admins/"+id(worker)+"/disabled", url.Values{"disabled": {"true"}})
	if p := other.open("/"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("a disabled account sees %s", p.Path)
	}
	for _, path := range []string{"/role", "/disabled"} {
		if p := b.send(http.MethodPost, "/admins/"+id(boss)+path, url.Values{"disabled": {"true"}}); p.Status < http.StatusBadRequest {
			t.Errorf("one's own %s: %d", path, p.Status)
		}
	}
	p = b.submit(p, "Add account", "name", "fresh", "password", "too short", "role", "admin")
	_, shown, err := p.form("Add account")
	s.Must(err)
	if p.Status != http.StatusBadRequest || shown.Get("name") != "fresh" || shown.Get("role") != "admin" || shown.Get("password") != "" {
		t.Errorf("a short password: %d %v", p.Status, shown)
	}
	has(t, "the page", b.submit(p, "Add account", "password", password).text(), "Account fresh added.")
	fresh := s.visitor()
	fresh.submit(fresh.open("/login"), "Sign in", "name", "fresh", "password", password)
	if p := fresh.open("/tokens"); p.Status != http.StatusOK {
		t.Errorf("the new administrator sees %d", p.Status)
	}

	forgotten := func(name string) string { return "/admins/" + id(name) + "/password" }
	p = b.open("/admins")
	if strings.Contains(p.Body, forgotten("colleague@example.com")) || !strings.Contains(p.Body, forgotten(worker)) {
		t.Errorf("who can get a new password: %s", p.text())
	}
	if p := b.send(http.MethodPost, forgotten("fresh"), url.Values{"password": {"too short"}}); p.Status != http.StatusBadRequest || !strings.Contains(p.text(), "Passwords need at least 12 characters.") {
		t.Errorf("a short new password: %d", p.Status)
	}
	if p := b.send(http.MethodPost, forgotten("colleague@example.com"), url.Values{"password": {password}}); p.Status != http.StatusNotFound {
		t.Errorf("a password for single sign-on: %d", p.Status)
	}
	const next = "another long password"
	has(t, "the page", b.follow(b.send(http.MethodPost, forgotten("fresh"), url.Values{"password": {next}})).text(), "New password set.")
	if p := fresh.open("/tokens"); !strings.HasPrefix(p.Path, "/login") {
		t.Errorf("an account with a new password still sees %s", p.Path)
	}
	if p := fresh.submit(fresh.open("/login"), "Sign in", "name", "fresh", "password", next); p.Path != "/" || !strings.Contains(fresh.open("/admins").Body, "fresh") {
		t.Errorf("the new password shows %s", p.Path)
	}

	p = b.submit(b.open("/tokens"), "Create token", "name", "script")
	token := regexp.MustCompile(`<code class="secret">([^<]+)</code>`).FindStringSubmatch(p.Body)
	if token == nil {
		t.Fatalf("no token is shown: %s", p.text())
	}
	call := func() int {
		return s.visitor().send(http.MethodGet, "/api/installations", nil, "Authorization", "Bearer "+token[1]).Status
	}
	if got := call(); got != http.StatusOK {
		t.Errorf("the token gets %d", got)
	}
	page := b.open("/tokens")
	has(t, "the page", page.text(), "script Created 20", "by boss", "Whatever still uses this token loses access at once.")
	lacks(t, "the page", page.Body, token[1])
	b.submit(page, "Delete")
	if got := call(); got != http.StatusUnauthorized {
		t.Errorf("a deleted token gets %d", got)
	}
}
