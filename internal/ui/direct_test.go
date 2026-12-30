package ui

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemcp"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	directly   = base + "/direct-messages"
	directBase = base + "/channels/direct"
	someChat   = "D0E2EP0001"
	secretive  = "U0E2EHIDDEN"
)

func (s *site) usedDirectly() {
	s.T.Helper()
	ctx := s.T.Context()
	s.spent(asked{s.Clock.Now(), 7, settings.DirectID, "one", 2.5})
	s.Must(pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var run string
		if err := tx.QueryRow(ctx, `with c as (insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, '1700000500.000001') returning id)
			insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, model, effort, answer_ts)
			select 'direct', 'mention', c.id, $1, $2, '1700000500.000001', $3, '1700000500.000001', 'x', 'done', 'answer', 'opus', 'high', '1700000501.000001' from c returning id`, team, someChat, secretive).Scan(&run); err != nil {
			return err
		}
		return settings.SaveVote(ctx, tx, run, secretive, "down", "wrong")
	}))
	_, err := s.DB.Exec(ctx, "update model_requests set user_id = $1 where channel_id = 'direct'", secretive)
	s.Must(err)
}

func TestThePageOfDirectMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-16", "DIR-20", "DIR-22")
	s := open(t)
	b := s.signedIn(boss)
	c := s.forge("Our forge")
	server := s.remote("docs", fakemcp.Tool{Name: "read_page", InputSchema: json.RawMessage(object), Annotations: map[string]any{"readOnlyHint": true}})
	s.Must(s.Settings.SavePermissions(t.Context(), "test", team, server.ID, settings.Permissions{Auto: true}))
	s.skill("", "on-call")
	s.skill("", "everywhere", forAll)
	has(t, "the first page", b.open(base+"/channels").Body, `href="`+directly+`"`)
	p := b.open(directly)
	has(t, "the page", p.text(), "Direct messages", "These settings apply to the direct messages of all users in this workspace.", "Off")
	lacks(t, "the page", p.text(), "New skill for this channel", "Trusted bots", "Schedules", "Webhooks", "Test channel", "Reset", "Reply in threads")

	p = b.submit(p, "Turn on")
	has(t, "turned on", p.text(), "Direct messages turned on.")
	if p.Path != directly {
		t.Errorf("turning on leads to %s", p.Path)
	}
	p = b.submit(p, "Save changes", "instructions", "Be short.", "model", "opus", "effort", "high")
	has(t, "saved", p.text(), "Saved.")
	action, form, err := toolForm(p)
	s.Must(err)
	form.Set("kind_forge", c.ID)
	p = b.follow(b.send(http.MethodPost, action, form))
	action, form, err = p.form("Save MCP servers")
	s.Must(err)
	form.Set("server", server.ID)
	p = b.follow(b.send(http.MethodPost, action, form))
	has(t, "with a server", p.text(), "Daily call limits", "How often all direct messages together may call each tool")
	p = b.submit(p, "Save budget", "monthlyUsd", "25")
	has(t, "with a budget", p.text(), "all model requests of all direct messages together", "Monthly budget set to $25.00.")
	if p.Path != directly {
		t.Errorf("the budget leads to %s", p.Path)
	}
	has(t, "the skills", p.text(), "on-call")
	now, err := s.Settings.Choices(t.Context(), team, settings.DirectID)
	s.Must(err)
	used, err := s.Settings.Assigned(t.Context(), team, someChat)
	s.Must(err)
	if now.Instructions != "Be short." || now.Model != "opus" || now.Effort != "high" || len(used) != 2 || s.budgetOf(settings.DirectID) != "25.00" {
		t.Errorf("stored are %+v, %d tools, budget %s", now, len(used), s.budgetOf(settings.DirectID))
	}
	for _, tab := range []string{"/settings", "/tools"} {
		if p := b.open(directBase + tab); p.Path != directly || p.Status != http.StatusOK {
			t.Errorf("%s leads to %s, %d", tab, p.Path, p.Status)
		}
	}
	has(t, "turned off", b.submit(b.open(directly), "Turn off").text(), "Direct messages turned off.")
}

func toolForm(p page_) (string, url.Values, error) {
	at := strings.Index(p.Body, `action="`+directBase+`/tools"`)
	if at < 0 {
		return "", nil, http.ErrMissingFile
	}
	start := strings.LastIndex(p.Body[:at], "<form")
	return page_{Path: p.Path, Body: p.Body[start:]}.form("Save changes")
}

func TestOnlyAnAdministratorSeesDirectMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-21")
	s := open(t)
	s.furnish()
	s.DirectOn()
	chief, b := s.signedIn(boss), s.signedIn(worker)
	lacks(t, "the navigation of a member", b.open(base+"/channels").Body, directly)
	if p := b.open(directly); p.Status != http.StatusForbidden {
		t.Errorf("a member opens the page: %d", p.Status)
	}
	unknown := b.open(base + "/channels/C0E2ENOBODY/no-such-page").Status
	if unknown != http.StatusNotFound {
		t.Fatalf("an unknown address answers %d", unknown)
	}
	before := s.latest().ID
	fill := func(pattern, channel string) string {
		return strings.NewReplacer("{team}", team, "{channel}", channel, "{id}", "1", "{kind}", "forge", "{$}", "").Replace(pattern)
	}
	tried := 0
	for _, r := range s.UI.routes {
		method, pattern, _ := strings.Cut(r.pattern, " ")
		if !strings.Contains(pattern, "{channel}") || strings.HasPrefix(pattern, "/api/") {
			continue
		}
		tried++
		for _, channel := range []string{settings.DirectID, someChat} {
			if p := b.send(method, fill(pattern, channel), url.Values{"enabled": {"false"}}); p.Status != http.StatusNotFound && !(p.Status == http.StatusForbidden && r.who == admin) {
				t.Errorf("a member gets %d from %s %s", p.Status, method, fill(pattern, channel))
			}
		}
		if p := chief.send(method, fill(pattern, someChat), url.Values{"enabled": {"false"}}); p.Status != http.StatusNotFound {
			t.Errorf("an administrator gets %d from %s %s", p.Status, method, fill(pattern, someChat))
		}
		if servesDirect[r.pattern] {
			continue
		}
		if p := chief.send(method, fill(pattern, settings.DirectID), nil); p.Status != http.StatusNotFound {
			t.Errorf("an administrator gets %d from %s %s", p.Status, method, fill(pattern, settings.DirectID))
		}
	}
	if tried < 20 {
		t.Errorf("only %d addresses were tried", tried)
	}
	for pattern := range servesDirect {
		method, path, _ := strings.Cut(fill(pattern, settings.DirectID), " ")
		if _, found := s.UI.mux.Handler(httptest.NewRequest(method, path, nil)); found != pattern {
			t.Errorf("%s is the address %q", pattern, found)
		}
	}
	if s.latest().ID != before {
		t.Errorf("something was changed: %+v", s.latest())
	}
	c := s.script()
	for _, path := range []string{"/tools", "/budget", "/skills", "/mcp-servers"} {
		if status, _ := c.call(http.MethodGet, api+"/channels/"+someChat+path, ""); status != http.StatusNotFound {
			t.Errorf("the API answers %d for a single chat at %s", status, path)
		}
	}
}

func TestMembersReadNothingOfTheSettingsOfDirectMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-21", "DIR-26", "DIR-27", "DIR-32")
	s := open(t)
	forge := s.forge("Our forge")
	server := s.remote("docs", fakemcp.Tool{Name: "read_page", InputSchema: json.RawMessage(object), Annotations: map[string]any{"readOnlyHint": true}})
	skill := s.skill("", "on-call")
	for range shownChanges {
		s.Must(s.Settings.MarkTest(t.Context(), "somebody", team, rig.Channel, true))
		s.Must(s.Settings.MarkTest(t.Context(), "somebody", team, rig.Channel, false))
	}
	c := s.script()
	const place = api + "/channels/direct"
	mark := func(path string) string {
		found, _ := at(c.must(http.MethodGet, place+path, ""), "fingerprint").(string)
		return found
	}
	c.must(http.MethodPut, place, `{"enabled":true}`)
	c.must(http.MethodPut, place+"/tools/forge", `{"instanceId":"`+forge.ID+`"}`)
	c.must(http.MethodPut, place+"/model", `{"key":"opus","fingerprint":"`+mark("/tools")+`"}`)
	c.must(http.MethodPut, place+"/prompt", `{"text":"Nobody else reads this.","fingerprint":"`+mark("/tools")+`"}`)
	c.must(http.MethodPut, place+"/budget", `{"monthlyUsd":"2.13"}`)
	c.must(http.MethodPut, place+"/mcp-servers", `{"serverIds":["`+server.ID+`"],"fingerprint":"`+mark("/mcp-servers")+`"}`)
	c.must(http.MethodPut, place+"/mcp-servers/"+server.ID+"/limits", `{"tool":"read_page","dailyCalls":3}`)
	c.must(http.MethodPut, place+"/skills", `{"skillIds":["`+skill.ID+`"],"fingerprint":"`+mark("/skills")+`"}`)
	s.usedDirectly()

	chief, b := s.signedIn(boss), s.signedIn(worker)
	has(t, "the audit log of an administrator", chief.shown("/audit"), "Direct messages in E2E", "Nobody else reads this.", "2.13", "channel.mcpLimit", "skill.assign", "tool.assignments")
	has(t, "the first page of an administrator", chief.shown("/"), "Direct messages have used their monthly budget", "$2.13", "Direct messages in E2E")
	has(t, "Analytics of an administrator", chief.shown("/analytics"), "of $2.13 spent")
	if n, m := len(b.rows("/audit")), strings.Count(b.open("/").Body, `<span class="tag">`); n != shownChanges || m != recentChanges {
		t.Errorf("a member reads %d changes and %d recent ones", n, m)
	}
	lacks(t, "the first page of a member", b.shown("/"), "Direct messages")
	lacks(t, "the audit log of a member", b.shown("/audit"), "Direct messages", "direct", "mcpLimit", "skill.assign", "tool.assignments")
	has(t, "Analytics of a member", b.shown("/analytics"), "Direct messages")
	for _, path := range []string{base + "/tools/" + forge.ID, base + "/tools/" + server.ID, library + "/" + skill.ID} {
		has(t, path, b.shown(path), "Used by direct messages Direct messages")
		has(t, path+" of an administrator", chief.open(path).Body, `<a href="`+directly+`">Direct messages</a>`)
	}
	b.crawl(func(p page_) {
		lacks(t, p.Path+" of a member", p.Body, directly, directBase, "Nobody else reads this.", "2.13")
	})
}

func TestWhichScopesDirectMessagesLack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-23")
	s := open(t)
	b := s.signedIn(boss)
	lacks(t, "with all scopes", b.shown(directly), "The Slack app lacks")
	s.Slack.Lack("im:history")
	has(t, "without one", b.shown(directly), "The Slack app lacks im:history, so direct messages do not reach the assistant.")
	s.Slack.Lack("im:history", "im:read")
	has(t, "without both", b.shown(directly), "The Slack app lacks im:history and im:read,")
}

func TestDirectMessagesInTheAPI(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-22", "DIR-24")
	s := open(t)
	c := s.script()
	forge := s.forge("Our forge")
	server := s.remote("docs", fakemcp.Tool{Name: "read_page", InputSchema: json.RawMessage(object), Annotations: map[string]any{"readOnlyHint": true}})
	skill := s.skill("", "on-call")
	const place = api + "/channels/direct"
	c.must(http.MethodPut, place, `{"enabled":true}`)
	c.must(http.MethodPut, place+"/tools/forge", `{"instanceId":"`+forge.ID+`"}`)
	mark := func(path string) string {
		found, _ := at(c.must(http.MethodGet, place+path, ""), "fingerprint").(string)
		return found
	}
	c.must(http.MethodPut, place+"/model", `{"key":"opus","fingerprint":"`+mark("/tools")+`"}`)
	c.must(http.MethodPut, place+"/prompt", `{"text":"Be short.","fingerprint":"`+mark("/tools")+`"}`)
	c.must(http.MethodPut, place+"/budget", `{"monthlyUsd":"25"}`)
	c.must(http.MethodPut, place+"/mcp-servers", `{"serverIds":["`+server.ID+`"],"fingerprint":"`+mark("/mcp-servers")+`"}`)
	c.must(http.MethodPut, place+"/mcp-servers/"+server.ID+"/limits", `{"tool":"read_page","dailyCalls":3}`)
	c.must(http.MethodPut, place+"/skills", `{"skillIds":["`+skill.ID+`"],"fingerprint":"`+mark("/skills")+`"}`)
	now, err := s.Settings.Choices(t.Context(), team, settings.DirectID)
	s.Must(err)
	channel, err := s.Settings.Channel(t.Context(), team, someChat)
	s.Must(err)
	used, err := s.Settings.Assigned(t.Context(), team, someChat)
	s.Must(err)
	active, err := settings.ActiveSkills(t.Context(), s.DB, team, someChat)
	s.Must(err)
	if !channel.Enabled || now.Model != "opus" || now.Instructions != "Be short." || len(used) != 2 || len(active) != 1 || s.budgetOf(settings.DirectID) != "25.00" {
		t.Errorf("%+v, %+v, %d tools, %d skills", channel, now, len(used), len(active))
	}
	for path, body := range map[string]string{place + "/replies": `{"autoReplies":true,"newThreads":true,"fingerprint":"` + mark("/tools") + `"}`} {
		if status, _ := c.call(http.MethodPut, path, body); status != http.StatusNotFound {
			t.Errorf("%s answers %d", path, status)
		}
	}
	if status, _ := c.call(http.MethodPost, api+"/skills", `{"slug":"own","description":"How to.","instructions":"Look.","enabled":true,"channelId":"direct"}`); status < 400 || status >= 500 {
		t.Errorf("a skill of its own answers %d", status)
	}
	raw, err := json.Marshal(c.must(http.MethodGet, api+"/channels?live=1", ""))
	s.Must(err)
	if strings.Contains(string(raw), "direct") || strings.Contains(string(raw), "Direct") {
		t.Errorf("the list of channels has them: %s", raw)
	}
}

func TestDirectMessagesInAnalytics(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-25", "DIR-26", "DIR-27", "DIR-28")
	s := open(t)
	c := s.forge("Our forge")
	_, err := s.Settings.Assign(t.Context(), "test", team, settings.DirectID, map[string]string{"forge": c.ID})
	s.Must(err)
	s.DirectOn()
	s.Slack.OpenDirect(someChat, secretive)
	s.Slack.AddUser(fakeslack.User{ID: secretive, Name: "hidden-person"})
	s.usedDirectly()
	s.limit(settings.DirectID, "1")
	b := s.signedIn(boss)
	p := b.open("/analytics")
	has(t, "the page", p.text(), "Direct messages opus high 0 1 Wrong or outdated")
	lacks(t, "the page", p.text(), "#Direct messages", "#direct")
	if n := strings.Count(p.Body, "https://slack.com/archives/"); n != 0 {
		t.Errorf("%d links to Slack", n)
	}
	chosen := b.open("/analytics?channel=" + team + "/direct")
	has(t, "the filter", chosen.text(), "$2.50")
	if p := b.open("/analytics?channel=" + team + "/" + someChat); p.Status != http.StatusBadRequest {
		t.Errorf("a single chat in the filter answers %d", p.Status)
	}
	has(t, "the connection", b.open(base+"/tools/"+c.ID).Body, `<a href="`+directly+`">Direct messages</a>`)
	lacks(t, "the channels", b.shown(base+"/channels"), "is not in")
	has(t, "the first page", b.shown("/"), "Direct messages have used their monthly budget")
	export := b.open("/costs.csv?group=channel").Body
	if !strings.Contains(export, "Direct messages") || strings.Contains(export, "#Direct") {
		t.Errorf("the export: %s", export)
	}
	s.spent(asked{s.Clock.Now(), 8, rig.Channel, "one", 1.0})
	_, expensive, found := strings.Cut(b.open("/analytics?tab=models").Body, "<h2>Most expensive threads</h2>")
	expensive, _, _ = strings.Cut(expensive, "</section>")
	if !found || strings.Contains(expensive, "Direct messages") || !strings.Contains(expensive, "https://slack.com/archives/"+rig.Channel+"/") || strings.Count(expensive, "https://slack.com/") != 1 {
		t.Errorf("the most expensive threads: %s", expensive)
	}
	hidden := []string{someChat, secretive, "hidden-person"}
	b.crawl(func(p page_) { lacks(t, p.Path, p.Body, hidden...) })
	lacks(t, "the export", export, hidden...)
	script := s.script()
	for _, path := range []string{"/api/costs?group=channel", "/api/audit", api + "/channels", "/api/installations"} {
		raw, err := json.Marshal(script.must(http.MethodGet, path, ""))
		s.Must(err)
		lacks(t, path, string(raw), hidden...)
	}
}

func TestTheSlackAppAsksForDirectMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-31")
	raw, err := os.ReadFile("../../deploy/slack-app-settings.json")
	if err != nil {
		t.Fatal(err)
	}
	var definition map[string]any
	if err := json.Unmarshal(raw, &definition); err != nil {
		t.Fatal(err)
	}
	asked, _ := at(definition, "oauth_config", "scopes", "bot").([]any)
	events, _ := at(definition, "settings", "event_subscriptions", "bot_events").([]any)
	for _, scope := range []string{"im:history", "im:read"} {
		if !slices.Contains(asked, any(scope)) || !slices.Contains(scopes, scope) {
			t.Errorf("the scope %s is not asked for", scope)
		}
	}
	if !slices.Contains(events, any("message.im")) {
		t.Errorf("the events are %v", events)
	}
	if home := at(definition, "features", "app_home"); at(home, "messages_tab_enabled") != true || at(home, "messages_tab_read_only_enabled") != false {
		t.Errorf("the Messages tab is %v", home)
	}
}
