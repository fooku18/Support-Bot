package ui

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b *browser) installLink() string {
	b.T.Helper()
	p := b.submit(b.open("/workspaces"), "Add to Slack")
	for _, m := range linkTag.FindAllStringSubmatch(p.Body, -1) {
		if to := attributes(m[1])["href"]; strings.HasPrefix(to, "https://slack.com/") {
			has(b.T.(*testing.T), "the page", p.text(), to)
			has(b.T.(*testing.T), "the page", p.text(), "Send this link to them alone.")
			return to
		}
	}
	b.T.Fatalf("no link to Slack: %s", p.text())
	return ""
}

func (s *site) approved(link, code string) string {
	s.T.Helper()
	u, err := url.Parse(link)
	s.Must(err)
	q := u.Query()
	if u.Path != "/oauth/v2/authorize" || q.Get("client_id") != fakeslack.ClientID || q.Get("redirect_uri") != s.server.URL+"/slack/oauth/callback" || !strings.Contains(q.Get("scope"), "chat:write") {
		s.T.Errorf("the link is %s", link)
	}
	return "/slack/oauth/callback?" + url.Values{"code": {code}, "state": {q.Get("state")}}.Encode()
}

func TestAddToSlack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-13")
	s := open(t)
	s.Must(s.Settings.RemoveWorkspace(t.Context(), "test", team))
	b := s.signedIn(boss)
	link := b.installLink()
	stranger := s.visitor()
	p := stranger.open(s.approved(link, fakeslack.OAuthCode))
	if p.Status != http.StatusOK {
		t.Fatalf("installing answers %d: %s", p.Status, p.text())
	}
	has(t, "the page", p.text(), "The app is installed in E2E.")
	w, err := s.Settings.Workspace(t.Context(), team)
	s.Must(err)
	if w.InstalledBy != "slack:"+team+"/U0E2EADMIN" || w.BotUserID != fakeslack.BotUser || w.BotID != fakeslack.BotID || !strings.Contains(w.Scopes, "chat:write") {
		t.Errorf("stored %+v", w)
	}
	if token, err := s.Settings.BotToken(t.Context(), team); err != nil || token != fakeslack.BotToken {
		t.Errorf("the token is not stored: %v", err)
	}
	if p := stranger.open(s.approved(link, fakeslack.OAuthCode)); p.Status != http.StatusBadRequest {
		t.Errorf("the link works twice: %d", p.Status)
	}
	if p := b.open(s.approved(b.installLink(), fakeslack.OAuthCode)); p.Path != "/workspaces" || !strings.Contains(p.text(), "The app is installed in E2E.") {
		t.Errorf("an administrator ends at %s: %s", p.Path, p.text())
	}
	if c := s.latest(); c.Action != "workspace.pair" || c.Actor != boss {
		t.Errorf("recorded %+v", c)
	}
	if p := stranger.open("/slack/oauth/callback?state=made-up&code=" + fakeslack.OAuthCode); p.Status != http.StatusBadRequest {
		t.Errorf("a made-up link: %d", p.Status)
	}
	s.UI.SlackApp = SlackApp{}
	lacks(t, "the page", b.shown("/workspaces"), "Add to Slack")
	if p := b.send(http.MethodPost, "/slack/install", nil); p.Status != http.StatusConflict {
		t.Errorf("without a Slack app: %d", p.Status)
	}
}

func TestTheManifestFitsTheInstallation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-13")
	raw, err := os.ReadFile("../../deploy/slack-app-settings.json")
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		OAuth struct {
			Redirects []string `json:"redirect_urls"`
			Scopes    struct {
				Bot []string `json:"bot"`
			} `json:"scopes"`
		} `json:"oauth_config"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if want := []string{"https://ADMIN_HOST" + callback}; !slices.Equal(manifest.OAuth.Redirects, want) {
		t.Errorf("the manifest leads back to %q", manifest.OAuth.Redirects)
	}
	asked, offered := slices.Sorted(slices.Values(scopes)), slices.Sorted(slices.Values(manifest.OAuth.Scopes.Bot))
	if !slices.Equal(asked, offered) {
		t.Errorf("the link asks for %q, the app has %q", asked, offered)
	}
}

func TestAnInstallationThatDoesNotCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-14")
	s := open(t)
	s.Must(s.Settings.RemoveWorkspace(t.Context(), "test", team))
	b := s.signedIn(boss)
	for says, c := range map[string]struct {
		code    string
		differs map[string]any
	}{
		"The installation was canceled in Slack. Nothing was changed.":                    {},
		"Slack answers with an error (invalid_code).":                                     {code: "another-code"},
		"The app was installed for a whole organization. Install it in one workspace.":    {fakeslack.OAuthCode, map[string]any{"is_enterprise_install": true, "team": nil}},
		"The token belongs to another workspace or bot than Slack names.":                 {fakeslack.OAuthCode, map[string]any{"team": map[string]any{"id": "T0E2E00002", "name": "Other"}}},
		"Slack returned no token of a bot for the workspace.":                             {fakeslack.OAuthCode, map[string]any{"token_type": "user"}},
		"The token belongs to another workspace or bot than Slack names. ":                {fakeslack.OAuthCode, map[string]any{"bot_user_id": "U0E2EB0002"}},
		"Slack returned no token of a bot for the workspace. ":                            {fakeslack.OAuthCode, map[string]any{"access_token": nil}},
		"This installation link has expired or was used before. An administrator creates": {fakeslack.OAuthCode, nil},
	} {
		s.Slack.Installs(c.differs)
		back := s.approved(b.installLink(), c.code)
		if c.differs == nil && c.code == fakeslack.OAuthCode {
			back += "x"
		}
		p := s.visitor().open(back)
		if p.Status < http.StatusBadRequest {
			t.Errorf("%q answers %d", says, p.Status)
		}
		has(t, "the page", p.text(), strings.TrimSpace(says))
	}
	if all, err := s.Settings.Workspaces(t.Context()); err != nil || len(all) != 0 {
		t.Errorf("stored %+v, %v", all, err)
	}
}

func (b *browser) rows(path string) []string {
	b.T.Helper()
	p := b.open(path)
	if p.Status != http.StatusOK {
		b.T.Fatalf("%s answers %d", path, p.Status)
	}
	var out []string
	for _, row := range strings.Split(p.Body, `<div class="row">`)[1:] {
		out = append(out, text(row))
	}
	return out
}

func TestTheListOfChannels(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-15")
	s := open(t)
	add := func(id, name string, on bool, members ...string) {
		s.Slack.AddChannel(fakeslack.Channel{ID: id, Name: name, Members: append(members, rig.Requester)})
		if on {
			s.Must(rig.TurnOn(t.Context(), s.Settings, id, name))
		}
	}
	add("C0E2EC0002", "zebra", true, fakeslack.BotUser)
	add("C0E2EC0003", "partners", true, fakeslack.BotUser)
	add("C0E2EC0004", "left", true)
	add("C0E2EC0005", "fresh", false, fakeslack.BotUser)
	add("C0E2EC0006", "forgotten", true)
	add("C0E2EC0007", "elsewhere", false)
	s.Must(s.Settings.TurnOff(t.Context(), "test", team, "C0E2EC0006"))
	s.Must(s.Settings.SeeShared(t.Context(), team, "C0E2EC0003", true))
	s.connect(forge, "Forge", map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "synthetic-token"})
	s.Must(rig.Choose(t.Context(), s.Settings, rig.Channel, func(c *settings.Choices) {
		c.AutoReplies, c.NewThreads, c.Instructions, c.Effort = false, true, "Be brief.", "high"
	}))
	b := s.signedIn(worker)
	got := b.rows(base + "/channels")
	want := []string{
		"#alerts No follow-ups Answers new messages Own instructions Own model No tools",
		"#zebra No tools",
		"#left Not in the channel",
		"#partners Shared Waits for an administrator",
		"#fresh Off Turn on",
		"#forgotten Off Invite the assistant first",
	}
	if len(got) != len(want) {
		t.Fatalf("the rows are %q", got)
	}
	for i := range want {
		if !strings.HasPrefix(got[i], want[i]) {
			t.Errorf("row %d is %q, not %q", i, got[i], want[i])
		}
	}
	has(t, "the page", b.shown(base+"/channels"), "The assistant is in 4 channels and answers in 2.")
}

func TestWhenSlackDoesNotListTheChannels(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-16", "UIX-41")
	s := open(t)
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0002", Name: "fresh", Members: []string{fakeslack.BotUser}})
	broken := true
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if broken && method == "users.conversations" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	asked := func(times int, when string) {
		t.Helper()
		if got := len(s.Slack.Calls("users.conversations")); got != times {
			t.Errorf("%s Slack was asked %d times, not %d", when, got, times)
		}
	}
	b := s.signedIn(worker)
	page := b.shown(base + "/channels")
	has(t, "without a list the page", page, "#alerts", "Slack did not list the channels (missing_scope). Only channels with settings are shown")
	lacks(t, "without a list the page", page, "#fresh", "Not in the channel")
	b.shown(base + "/channels")
	asked(1, "within the first minute")
	broken = false
	s.Clock.Advance(61 * time.Second)
	has(t, "the page", b.shown(base+"/channels"), "#alerts", "#fresh")
	asked(2, "a minute after the failure")
	s.Clock.Advance(9 * time.Minute)
	b.shown(base + "/channels")
	asked(2, "within ten minutes")
	broken = true
	s.Clock.Advance(2 * time.Minute)
	page = b.shown(base + "/channels")
	has(t, "with an old list the page", page, "#alerts", "#fresh", "Slack did not list the channels (missing_scope). This is the list of 20")
	asked(3, "after ten minutes")

	broken = false
	if p := b.submit(b.open(base+"/channels"), "Refresh the list"); strings.Contains(p.text(), "Slack did not list") {
		t.Errorf("a refresh shows %s", p.text())
	}
	asked(4, "for a refresh")
	s.Slack.SetMembers(rig.Channel, rig.Requester)
	b.submit(b.open(base+"/channels"), "Refresh the list")
	has(t, "the page", b.shown(base+"/channels"), "Not in the channel")
	asked(5, "for the second refresh")
	s.Slack.SetMembers(rig.Channel, rig.Requester, fakeslack.BotUser)
	s.Clock.Advance(61 * time.Second)
	lacks(t, "the page", b.shown(base+"/channels"), "Not in the channel")
	asked(6, "a minute after a channel was missing")
}

func TestTurningAChannelOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-17", "UIX-9")
	s := open(t)
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0002", Name: "fresh", Members: []string{fakeslack.BotUser}})
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0003", Name: "partners", Shared: true, Members: []string{fakeslack.BotUser}})
	b, chief := s.signedIn(worker), s.signedIn(boss)
	enabled := func(id string) bool {
		c, err := s.Settings.Channel(t.Context(), team, id)
		s.Must(err)
		return c.Enabled
	}
	p := b.submit(b.open(base+"/channels"), "Turn on")
	if p.Path != base+"/channels/C0E2EC0002/settings" || !strings.Contains(p.text(), "Channel turned on.") || !enabled("C0E2EC0002") {
		t.Errorf("turning on shows %s: %s", p.Path, p.text())
	}
	if c := s.latest(); c.Actor != worker || c.Action != "channel.enable" {
		t.Errorf("recorded %+v", c)
	}
	if p := b.submit(p, "Turn off"); !strings.Contains(p.text(), "Channel turned off.") || enabled("C0E2EC0002") {
		t.Errorf("turning off shows %s", p.text())
	}
	old := b.open(base + "/channels/C0E2EC0002/settings")
	s.Slack.SetMembers("C0E2EC0002", rig.Requester)
	if p := b.submit(old, "Turn on"); p.Status != http.StatusConflict || !strings.Contains(p.text(), "The assistant is not in this channel") || enabled("C0E2EC0002") {
		t.Errorf("without the bot: %d %s", p.Status, p.text())
	}
	on := url.Values{"enabled": {"true"}}
	if p := b.send(http.MethodPost, base+"/channels/C0E2EC0003", on); p.Status != http.StatusForbidden || enabled("C0E2EC0003") {
		t.Errorf("a member turns a shared channel on: %d", p.Status)
	}
	if p := chief.follow(chief.send(http.MethodPost, base+"/channels/C0E2EC0003", on)); p.Status != http.StatusOK || !enabled("C0E2EC0003") {
		t.Errorf("an administrator turns a shared channel on: %d %s", p.Status, p.text())
	}
	if c, err := s.Settings.Channel(t.Context(), team, "C0E2EC0003"); err != nil || c.Waits() {
		t.Errorf("the channel waits: %+v %v", c, err)
	}
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	s.Must(s.Settings.TurnOff(t.Context(), "test", team, "C0E2EC0003"))
	if p := chief.send(http.MethodPost, base+"/channels/C0E2EC0003", on); p.Status != http.StatusBadGateway || enabled("C0E2EC0003") {
		t.Errorf("without an answer of Slack: %d", p.Status)
	}
}

func TestTheDefaults(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-18", "UIX-22")
	s := open(t)
	b := s.signedIn(boss)
	const path = base + "/defaults"
	stale := b.open(path)
	p := b.submit(stale, "Save changes", "instructions", "Be brief.\r\nBe kind.", "model", "opus", "planning_model", "opus", "coding_model", "sonnet", "effort", "high")
	has(t, "the page", p.text(), "Saved. New answers use it.")
	w, err := s.Settings.Workspace(t.Context(), team)
	s.Must(err)
	if want := (settings.Defaults{Instructions: "Be brief.\nBe kind.", Model: "opus", PlanningModel: "opus", CodingModel: "sonnet", Effort: "high"}); w.Defaults != want {
		t.Errorf("stored %+v", w.Defaults)
	}
	_, shown, err := p.form("Save changes")
	s.Must(err)
	if shown.Get("model") != "opus" || shown.Get("effort") != "high" || shown.Get("instructions") != "Be brief.\r\nBe kind." {
		t.Errorf("the page shows %v", shown)
	}
	p = b.submit(stale, "Save changes", "instructions", "Mine.", "model", "sonnet")
	_, shown, err = p.form("Save changes")
	s.Must(err)
	if p.Status != http.StatusConflict || shown.Get("instructions") != "Mine." || shown.Get("model") != "opus" || !strings.Contains(p.text(), "The defaults changed in the meantime.") {
		t.Errorf("an overtaken save: %d %v", p.Status, shown)
	}
	if w, _ = s.Settings.Workspace(t.Context(), team); w.Instructions != "Be brief.\nBe kind." || w.Model != "opus" {
		t.Errorf("an overtaken save stored %+v", w.Defaults)
	}
	if p = b.submit(p, "Save changes"); p.Status != http.StatusOK {
		t.Errorf("saving after a look: %d", p.Status)
	}
	if w, _ = s.Settings.Workspace(t.Context(), team); w.Instructions != "Mine." || w.Model != "opus" {
		t.Errorf("after a look stored %+v", w.Defaults)
	}

	p = b.submit(b.open(path), "Trust this bot", "bot", "B0123456789", "channels", rig.Channel+", C0E2EC0009")
	has(t, "the page", p.text(), "Trusted bot added.", "bot B0123456789 B0123456789 · #alerts, C0E2EC0009")
	p = b.submit(p, "Trust this bot", "bot", "B0123456780", "everywhere", "true")
	has(t, "the page", p.text(), "bot B0123456780 B0123456780 · all channels")
	p = b.submit(p, "Trust this bot", "bot", "nonsense", "channels", "C0E2EC0009")
	if _, shown, _ = p.form("Trust this bot"); p.Status != http.StatusBadRequest || shown.Get("bot") != "nonsense" || shown.Get("channels") != "C0E2EC0009" {
		t.Errorf("a wrong bot: %d %v", p.Status, shown)
	}
	p = b.submit(b.open(path), "Remove")
	bots, err := s.Settings.TrustedBots(t.Context(), team)
	s.Must(err)
	if len(bots) != 1 || bots[0].BotID != "B0123456789" || !slices.Equal(bots[0].Channels, []string{rig.Channel, "C0E2EC0009"}) {
		t.Errorf("trusted are %+v", bots)
	}
	has(t, "the page", p.text(), "Trusted bot removed.")

	p = b.submit(p, "Turn on")
	if w, _ = s.Settings.Workspace(t.Context(), team); !w.CrossPost {
		t.Error("cross-posting is off")
	}
	b.submit(p, "Turn off")
	if w, _ = s.Settings.Workspace(t.Context(), team); w.CrossPost {
		t.Error("cross-posting is on")
	}
}

func TestTheScopeForCrossPosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-40", "SET-41", "UIX-50")
	s := open(t)
	b := s.signedIn(worker)
	const lacking = "The Slack app lacks the scope chat:write.public, so the assistant posts only in channels it was invited to."
	silent := func(string, url.Values) *fakeslack.Fault { return &fakeslack.Fault{Status: http.StatusBadGateway} }
	for _, c := range []struct {
		stored        string
		lost, unasked bool
		says          bool
	}{
		{stored: "chat:write,users:read"},
		{stored: "chat:write,chat:write.public", lost: true, says: true},
		{stored: "", unasked: true},
		{stored: "chat:write,chat:write.public", unasked: true},
		{stored: "chat:write,users:read", unasked: true, says: true},
	} {
		s.Must(s.Settings.Pair(t.Context(), "test", settings.Workspace{TeamID: team, Name: "E2E", BotUserID: fakeslack.BotUser, BotID: fakeslack.BotID, Scopes: c.stored}, fakeslack.BotToken))
		s.Slack.Lack()
		if c.lost {
			s.Slack.Lack("chat:write.public")
		}
		s.Slack.SetFault(nil)
		if c.unasked {
			s.Slack.SetFault(silent)
		}
		if says := strings.Contains(b.shown(base+"/defaults"), lacking); says != c.says {
			t.Errorf("%+v: the page says so: %v", c, says)
		}
	}
}

type lateSlack struct {
	http.RoundTripper
	t *testing.T
}

func (l lateSlack) RoundTrip(r *http.Request) (*http.Response, error) {
	if !strings.HasSuffix(r.URL.Path, "/auth.test") {
		return l.RoundTripper.RoundTrip(r)
	}
	if until, limited := r.Context().Deadline(); !limited || time.Until(until) > 2*time.Second {
		l.t.Errorf("the page waits for Slack until %v", until)
		return nil, errors.New("nobody waits that long")
	}
	<-r.Context().Done()
	return l.RoundTripper.RoundTrip(r.WithContext(context.WithoutCancel(r.Context())))
}

func TestThePageDoesNotWaitForALateSlack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-58")
	s := open(t)
	b := s.signedIn(worker)
	const known = "chat:write,users:read"
	s.Must(s.Settings.Pair(t.Context(), "test", settings.Workspace{TeamID: team, Name: "E2E", BotUserID: fakeslack.BotUser, BotID: fakeslack.BotID, Scopes: known}, fakeslack.BotToken))
	client := *s.Transport.HTTP
	client.Transport = lateSlack{client.Transport, t}
	s.Transport.HTTP = &client
	if !strings.Contains(b.shown(base+"/defaults"), "The Slack app lacks the scope chat:write.public") {
		t.Error("the page does not show what was known")
	}
	if w, err := s.Settings.Workspace(t.Context(), team); err != nil || w.Scopes != known {
		t.Errorf("the late answer was stored: %q, %v", w.Scopes, err)
	}
}

func TestTheNamesOfBotsAreKept(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-41")
	s := open(t)
	_, err := s.Settings.SaveTrustedBots(t.Context(), "test", team, []settings.TrustedBot{{BotID: "B0123456789", Everywhere: true}, {BotID: "B0123456780", Everywhere: true}})
	s.Must(err)
	b := s.signedIn(worker)
	for i, wait := range []time.Duration{0, 59 * time.Minute, 2 * time.Minute} {
		s.Clock.Advance(wait)
		has(t, "the page", b.shown(base+"/defaults"), "bot B0123456789", "bot B0123456780")
		if got, want := len(s.Slack.Calls("bots.info")), []int{2, 2, 4}[i]; got != want {
			t.Errorf("after %v Slack was asked %d times, not %d", wait, got, want)
		}
	}
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault { return &fakeslack.Fault{Error: "bot_not_found"} })
	s.Clock.Advance(2 * time.Hour)
	for range 2 {
		has(t, "without an answer the page", b.shown(base+"/defaults"), "bot B0123456789")
	}
	if got := len(s.Slack.Calls("bots.info")); got != 6 {
		t.Errorf("for names that Slack refuses it was asked %d times, not 6", got)
	}
}

func TestRemovingAWorkspace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-35")
	s := open(t)
	b := s.signedIn(boss)
	p := b.open("/workspaces")
	has(t, "the page", p.text(), "Deletes the bot token and all channels, connections and credentials of this workspace.")
	p = b.submit(p, "Remove")
	has(t, "the page", p.text(), "Workspace E2E removed.", "No workspace yet.")
	if all, err := s.Settings.Workspaces(t.Context()); err != nil || len(all) != 0 {
		t.Errorf("left are %+v, %v", all, err)
	}
}
