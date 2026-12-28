package ui

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakemcp"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const hostile = `<hostile onclick="x">&amp;'"</script>{{.}}`

func (s *site) furnish() {
	s.T.Helper()
	ctx := s.T.Context()
	s.Probe = func(_ context.Context, c settings.Connection, _ settings.Credential) error {
		if c.Label == "partly" {
			return tool.PartlyRefused("Only some of it: %s", hostile)
		}
		return tool.Refused("The forge says %s", hostile)
	}
	for _, label := range []string{"broken " + hostile, "partly"} {
		c := s.connect(forge, label, map[string]any{"host": "forge.example.com", "projects": []string{"group/project"}}, settings.Credential{"token": "synthetic-token"})
		note := hostile
		c, err := s.Settings.SaveConnection(ctx, "test", team, c.ID, forge, settings.Edit{Note: &note})
		s.Must(err)
		s.Must(s.UI.Toolbox.Check(ctx, c))
	}
	s.connect(board, "unused", nil, nil)
	server := s.remote("docs", fakemcp.Tool{Name: "read_page", InputSchema: json.RawMessage(`{"type":"object"}`), Annotations: map[string]any{"readOnlyHint": true}}, fakemcp.Tool{Name: hostile, InputSchema: json.RawMessage(`{"type":"object"}`)})
	label := "Docs " + hostile
	_, err := s.Settings.SaveConnection(ctx, "test", team, server.ID, s.kindOf(server), settings.Edit{Label: &label})
	s.Must(err)
	s.Must(s.Settings.SavePermissions(ctx, "test", team, server.ID, settings.Permissions{Auto: true}))
	s.Must(s.Settings.SaveHints(ctx, "test", team, server.ID, map[string]string{"read_page": hostile}))
	s.Must(rig.GiveServers(ctx, s.Settings, rig.Channel, server.ID))
	s.Must(s.Settings.OpenToMembers(ctx, "test", team, server.ID, true))
	s.connect(settings.Kind{Name: "gone", Title: "Gone"}, "gone", nil, nil)
	for _, c := range []fakeslack.Channel{{ID: "C0E2EC0002", Name: "partners " + hostile, Shared: true}, {ID: "C0E2EC0003", Name: "quiet"}, {ID: "C0E2EC0004", Name: "left " + hostile}} {
		c.Members = []string{fakeslack.BotUser, rig.Requester}
		s.Slack.AddChannel(c)
		s.Must(rig.TurnOn(ctx, s.Settings, c.ID, c.Name))
	}
	s.Must(s.Settings.SeeShared(ctx, team, "C0E2EC0002", true))
	s.Must(s.Settings.TurnOff(ctx, "test", team, "C0E2EC0003"))
	s.Slack.SetMembers("C0E2EC0004", rig.Requester)
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0005", Name: "new " + hostile, Members: []string{fakeslack.BotUser}})
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0006", Name: "new and shared", Shared: true, Members: []string{fakeslack.BotUser}})
	s.Must(rig.Choose(ctx, s.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions = hostile }))
	s.planned(settings.Schedule, "nightly "+hostile, "</textarea>"+hostile)
	s.planned(settings.Webhook, "builds "+hostile, hostile)
	_, err = s.Settings.SaveDefaults(ctx, "somebody "+hostile, team, func(d *settings.Defaults) { d.Instructions = "</textarea>" + hostile })
	s.Must(err)
	_, err = s.Settings.SaveTrustedBots(ctx, "test", team, []settings.TrustedBot{{BotID: "B0123456789", Channels: []string{rig.Channel, "C0E2EC0009"}}, {BotID: "B0123456780", Everywhere: true}})
	s.Must(err)
	s.nameless("B0123456781")
	s.ignored("B0123456781", hostile, 1)
	foreign := func(d *settings.SkillDraft) {
		d.Description, d.Instructions = hostile, "</textarea>"+hostile
	}
	s.skill("", "general", foreign, forAll)
	s.skill("", "to-choose", foreign)
	s.skill(rig.Channel, "own", foreign)
	_, err = s.Accounts.NewToken(ctx, "somebody "+hostile, "script")
	s.Must(err)
	s.spent(asked{s.Clock.Now(), 1, "C0E2EC0002", hostile, 0.5}, asked{s.Clock.Now(), 2, rig.Channel, "one", 0.25})
	s.voted("1700000009.000009", [2]string{"down", "wrong"})
	s.wrote("1700000009.000009", hostile)
	s.limit("C0E2EC0004", "0")
	s.Must(s.Settings.Pair(ctx, "test", settings.Workspace{TeamID: "T0E2E00002", Name: "Other " + hostile, BotUserID: "U0E2EB0002", BotID: "B0E2EB0002"}, "xoxb-synthetic-2"))
}

var (
	linkTag = regexp.MustCompile(`<a([^>]*)>`)
	loads   = regexp.MustCompile(`(?i)<(script|link|img|iframe|object|embed|style|base|meta)\b[^>]*>`)
	allowed = regexp.MustCompile(`^<(meta charset="utf-8"|meta name="viewport" content="[^"]*"|link rel="stylesheet" href="/style\.css\?v=[0-9a-f]+")>$`)
	inTag   = regexp.MustCompile(`(?i)<[a-z][^>]*\s(style|on[a-z]+)=`)
	quoted  = regexp.MustCompile(`"[^"]*"`)
)

func (b *browser) crawl(each func(p page_)) {
	b.T.Helper()
	seen := map[string]bool{"/": true}
	for waiting := []string{"/"}; len(waiting) > 0; waiting = waiting[1:] {
		p := b.open(waiting[0])
		if p.Status != http.StatusOK {
			b.T.Errorf("a page links to %s, which answers %d: %s", waiting[0], p.Status, p.text())
		}
		each(p)
		for _, m := range linkTag.FindAllStringSubmatch(p.Body, -1) {
			to := attributes(m[1])["href"]
			if strings.HasPrefix(to, "/") && !seen[to] {
				seen[to] = true
				waiting = append(waiting, to)
			}
		}
	}
	for _, path := range []string{"/audit", "/account", "/analytics", alerts + "/tools", base + "/defaults", base + "/channels", base + "/tools", library} {
		if !seen[path] {
			b.T.Errorf("no page links to %s", path)
		}
	}
}

func (s *site) roleOf(method, path string) (role, string) {
	s.T.Helper()
	_, pattern := s.UI.mux.Handler(httptest.NewRequest(method, path, nil))
	for _, r := range s.UI.routes {
		if r.pattern == pattern {
			return r.who, pattern
		}
	}
	s.T.Fatalf("nothing answers %s %s", method, path)
	return admin, ""
}

func TestWhatAMemberMayDo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-9")
	s := open(t)
	s.furnish()
	free := []string{
		"POST /account/password", "POST /account/sign-out-everywhere", "POST /login", "POST /logout",
		"POST /workspaces/{team}/channels/refresh", "POST /workspaces/{team}/channels/{channel}",
		"POST /workspaces/{team}/channels/{channel}/schedules", "POST /workspaces/{team}/channels/{channel}/schedules/{id}", "POST /workspaces/{team}/channels/{channel}/schedules/{id}/delete",
		"POST /workspaces/{team}/channels/{channel}/schedules/{id}/enabled", "POST /workspaces/{team}/channels/{channel}/schedules/{id}/run",
		"POST /workspaces/{team}/channels/{channel}/servers",
		"POST /workspaces/{team}/channels/{channel}/settings",
		"POST /workspaces/{team}/channels/{channel}/skills", "POST /workspaces/{team}/channels/{channel}/skills/{id}", "POST /workspaces/{team}/channels/{channel}/skills/{id}/delete",
		"POST /workspaces/{team}/channels/{channel}/test", "POST /workspaces/{team}/channels/{channel}/tools", "POST /workspaces/{team}/channels/{channel}/tools/skills",
		"POST /workspaces/{team}/channels/{channel}/trusted-bots", "POST /workspaces/{team}/channels/{channel}/trusted-bots/{id}/delete",
		"POST /workspaces/{team}/channels/{channel}/webhooks", "POST /workspaces/{team}/channels/{channel}/webhooks/{id}", "POST /workspaces/{team}/channels/{channel}/webhooks/{id}/delete",
		"POST /workspaces/{team}/channels/{channel}/webhooks/{id}/enabled",
	}
	b := s.signedIn(worker)
	before := s.latest().ID
	fill := strings.NewReplacer("{team}", team, "{channel}", rig.Channel, "{id}", "1", "{$}", "")
	var open []string
	for _, r := range s.UI.routes {
		method, path, _ := strings.Cut(r.pattern, " ")
		if method == "POST" && r.who < admin {
			open = append(open, r.pattern)
		}
		if r.who == admin {
			if p := b.send(method, fill.Replace(path), url.Values{}); p.Status != http.StatusForbidden {
				t.Errorf("%s answers a member with %d", r.pattern, p.Status)
			}
		}
	}
	slices.Sort(open)
	if !slices.Equal(open, free) {
		t.Errorf("a member may send %q", open)
	}
	if now := s.latest(); now.ID != before {
		t.Errorf("a member changed something: %+v", now)
	}
	offered := map[string]bool{}
	b.crawl(func(p page_) {
		for _, m := range formTag.FindAllStringSubmatch(p.Body, -1) {
			a := attributes(m[1])
			who, pattern := s.roleOf("POST", a["action"])
			if offered[pattern] = true; who == admin && !strings.Contains(m[2], "<fieldset disabled>") {
				t.Errorf("%s offers a member %s", p.Path, pattern)
			}
			if strings.Contains(m[2], "<fieldset disabled>") {
				lacks(t, p.Path, m[2], "<button")
			}
		}
	})
	if !offered["POST /workspaces/{team}/channels/{channel}/tools"] {
		t.Errorf("a member is offered %v", offered)
	}
	b = s.signedIn(boss)
	b.crawl(func(p page_) {
		for _, m := range formTag.FindAllStringSubmatch(p.Body, -1) {
			_, pattern := s.roleOf("POST", attributes(m[1])["action"])
			offered[pattern] = true
		}
	})
	for _, r := range s.UI.routes {
		if strings.HasPrefix(r.pattern, "POST ") && !offered[r.pattern] && r.pattern != "POST /login" {
			t.Errorf("no page offers an administrator %s", r.pattern)
		}
	}
}

func TestPagesShowTextAndRunNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-32", "UIX-33", "UIX-7")
	s := open(t)
	s.furnish()
	seen := 0
	check := func(p page_) {
		if p.Header.Get("Content-Type") == "text/csv; charset=utf-8" {
			return
		}
		if strings.Contains(strings.ToLower(p.Body), "<hostile") || strings.Contains(p.Body, "</script>") {
			t.Errorf("%s holds foreign markup", p.Path)
		}
		if strings.Contains(p.text(), hostile) {
			seen++
		}
		for _, tag := range loads.FindAllString(p.Body, -1) {
			if !allowed.MatchString(tag) {
				t.Errorf("%s holds %s", p.Path, tag)
			}
		}
		if m := inTag.FindString(quoted.ReplaceAllString(p.Body, `""`)); m != "" {
			t.Errorf("%s holds %s", p.Path, m)
		}
		if got := p.Header.Get("Content-Security-Policy"); got != "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" {
			t.Errorf("%s allows %q", p.Path, got)
		}
		if p.Header.Get("X-Content-Type-Options") != "nosniff" || p.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s has the headers %v", p.Path, p.Header)
		}
	}
	b := s.signedIn(boss)
	b.crawl(check)
	if seen < 8 {
		t.Errorf("only %d pages show the foreign text", seen)
	}
	check(b.open("/nothing"))
	check(s.visitor().open("/login"))
	check(b.submit(b.open("/tokens"), "Create token", "name", hostile))
	check(b.submit(b.open("/admins"), "Add account", "name", hostile, "password", "short"))
	style := b.open(regexp.MustCompile(`/style\.css[^"]*`).FindString(b.open("/").Body))
	if style.Status != http.StatusOK || style.Header.Get("Content-Type") != "text/css; charset=utf-8" || regexp.MustCompile(`url\(|@import|https?:`).MatchString(style.Body) {
		t.Errorf("the style sheet: %d %s", style.Status, style.Header.Get("Content-Type"))
	}
}

func TestOtherWebsitesChangeNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-7")
	s := open(t)
	b := s.signedIn(boss)
	form := url.Values{"enabled": {"false"}}
	for _, header := range [][]string{{"Origin", "https://example.org"}, {"Origin", "null"}, {"Origin", "", "Sec-Fetch-Site", "cross-site"}, {"Origin", "", "Sec-Fetch-Site", "same-site"}} {
		if p := b.send(http.MethodPost, alerts, form, header...); p.Status != http.StatusForbidden {
			t.Errorf("%v: %d", header, p.Status)
		}
	}
	if !s.channel().Enabled {
		t.Error("another website turned the channel off")
	}
	if p := b.send(http.MethodPost, alerts, form); p.Status != http.StatusSeeOther || s.channel().Enabled {
		t.Errorf("the page itself: %d", p.Status)
	}
}

func TestOnlyHTTPS(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-8")
	s := open(t)
	for path, want := range map[string]int{"/login": http.StatusOK, "/api/installations": http.StatusUnauthorized, "/style.css": http.StatusOK} {
		for header, status := range map[string]int{"": http.StatusForbidden, "http": http.StatusForbidden, "https": want} {
			r := httptest.NewRequest(http.MethodGet, "http://lumi.example.com"+path, nil)
			r.Header.Set("X-Forwarded-Proto", header)
			w := httptest.NewRecorder()
			s.UI.ServeHTTP(w, r)
			if w.Code != status {
				t.Errorf("%s over %q: %d", path, header, w.Code)
			}
		}
	}
}

func TestAnErrorSaysNothingInternal(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-36")
	s := open(t)
	b := s.signedIn(boss)
	_, err := s.DB.Exec(t.Context(), "alter table audit rename to elsewhere")
	s.Must(err)
	p := b.open("/audit?code=synthetic-code")
	if p.Status != http.StatusInternalServerError {
		t.Errorf("the page answers %d", p.Status)
	}
	has(t, "the page", p.text(), "Something went wrong on the server. Its log says what.")
	lacks(t, "the page", p.text(), "relation", "SQLSTATE", "select")
	has(t, "the log", s.Logged(), `relation \"audit\" does not exist`, "path=/audit ")
	lacks(t, "the log", s.Logged(), "synthetic-code")
	if p := b.open("/nothing"); p.Status != http.StatusNotFound || !strings.Contains(p.text(), "There is nothing at this address.") {
		t.Errorf("an unknown page: %d %s", p.Status, p.text())
	}
	for _, path := range []string{"/workspaces/T0E2E09999/channels", base + "/channels/C0E2EC0009/settings", base + "/tools/con_0", "/workspaces/%3Cx%3E/channels"} {
		if p := b.open(path); p.Status != http.StatusNotFound {
			t.Errorf("%s: %d", path, p.Status)
		}
	}
}

func TestTheSizeOfARequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-40")
	s := open(t)
	b := s.signedIn(boss)
	longest := strings.Repeat("🚨", settings.LongestText)
	for _, text := range []string{longest, strings.Repeat("🔥", settings.LongestText)} {
		if p := b.submit(b.open(alerts+"/settings"), "Save changes", "instructions", text); p.Status != http.StatusOK {
			t.Fatalf("the longest text: %d %s", p.Status, p.text()[:200])
		}
	}
	if p := b.send(http.MethodPost, alerts+"/settings", url.Values{"instructions": {strings.Repeat("a", 256<<10)}}); p.Status != http.StatusRequestEntityTooLarge {
		t.Errorf("more than 256 KiB: %d", p.Status)
	}
}
