package ui

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"lumi/e2e/fakemcp"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (s *site) kindOf(c settings.Connection) settings.Kind {
	k, _ := s.UI.kind(c.Kind)
	return k
}

func (s *site) remote(slug string, tools ...fakemcp.Tool) settings.Connection {
	s.T.Helper()
	s.Server.SetTools(tools...)
	kind, _ := s.UI.kind(settings.Remote)
	c := s.connect(kind, strings.ToUpper(slug), map[string]any{"slug": slug, "endpoint": "https://mcp.example.com/mcp"}, settings.Credential{"token": "synthetic-bearer-token"})
	s.Must(s.UI.Toolbox.Check(s.T.Context(), c))
	return c
}

func offering(name string, annotations map[string]any, input string) fakemcp.Tool {
	return fakemcp.Tool{Name: name, InputSchema: json.RawMessage(input), Annotations: annotations}
}

const object = `{"type":"object"}`

func (s *site) offered(c settings.Connection) string {
	s.T.Helper()
	now, err := s.Settings.Server(s.T.Context(), c)
	s.Must(err)
	var out []string
	for _, t := range now.Tools {
		if now.Offers(t) {
			out = append(out, t.Name)
		}
	}
	return strings.Join(out, " ")
}

func TestAddingAServerAndItsPermissions(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-1", "MCP-3", "MCP-12", "MCP-13", "MCP-14", "MCP-15", "MCP-16", "MCP-17", "MCP-20", "MCP-21")
	s := open(t)
	b := s.signedIn(boss)
	safe := map[string]any{"readOnlyHint": true}
	tools := []fakemcp.Tool{offering("read_page", safe, object), offering("list_pages", nil, object), offering("execute_sql", safe, object), offering("wipe", map[string]any{"destructiveHint": true}, object)}
	s.Server.SetTools(tools...)
	p := b.submit(b.open(base+"/tools/new?kind=mcp"), "Add and check", "label", "Docs", "field_slug", "docs", "field_endpoint", "https://mcp.example.com/mcp", "field_token", "synthetic-bearer-token")
	has(t, "the new server", p.text(), "Connection added.", "Works", "These permissions apply to every channel",
		"read_page Read-only", "list_pages Unannotated · make sure the token is read-only", "execute_sql Blocked by name · allow only if this server itself refuses writes", "wipe Blocked · the server marks it as destructive")
	path := p.Path
	id := path[strings.LastIndex(path, "/")+1:]
	c, err := s.Settings.Connection(t.Context(), team, id)
	s.Must(err)
	if got := s.offered(c); got != "" {
		t.Errorf("a new server offers %q", got)
	}
	p = b.submit(p, "Save permissions", "mode", "auto")
	if got := s.offered(c); got != "read_page" {
		t.Errorf("Auto offers %q", got)
	}
	p = b.submit(p, "Save permissions", "mode", "auto", "auto_read_page", "")
	if got := s.offered(c); got != "" {
		t.Errorf("Auto offers %q after it was unchecked", got)
	}
	p = b.submit(p, "Save permissions", "mode", "custom", "custom_read_page", "true", "custom_execute_sql", "true")
	if got := s.offered(c); got != "execute_sql read_page" {
		t.Errorf("Custom offers %q", got)
	}
	p = b.submit(p, "Save when to use", "hint_read_page", "Reads one page.")
	has(t, "the page", p.Body, `name="hint_read_page" value="Reads one page."`)

	stale := p
	tools[0] = offering("read_page", safe, `{"type":"object","properties":{"name":{"type":"string"}}}`)
	s.Server.SetTools(append(tools[:2], offering("find_page", safe, object))...)
	p = b.submit(p, "Check now")
	has(t, "the page after a change", p.text(), "3 tool changes to review", "find_page is new", "read_page changed, review before use", "execute_sql disappeared", "read_page Not offered")
	has(t, "the list", b.shown(base+"/tools"), "3 tool changes to review")
	has(t, "the overview", b.shown("/"), "Docs: 3 tool changes to review")
	if got := s.offered(c); got != "" {
		t.Errorf("a changed tool is offered: %q", got)
	}
	refused := b.submit(stale, "Save permissions")
	if refused.Status != http.StatusConflict || !strings.Contains(refused.text(), "The tools of this server changed in the meantime.") {
		t.Errorf("a save of the page before the change: %d %s", refused.Status, refused.text())
	}
	p = b.submit(p, "Save permissions", "custom_execute_sql", "")
	has(t, "the page after the review", p.text(), "Tool permissions saved.")
	lacks(t, "the page after the review", p.text(), "to review", "is new", "execute_sql")
	if got := s.offered(c); got != "read_page" {
		t.Errorf("after the review it offers %q", got)
	}
	p = b.submit(p, "Save and check", "field_slug", "wiki")
	has(t, "another slug", p.text(), "Slug stays as it was added.")
	p = b.submit(b.open(path), "Save and check", "field_endpoint", "https://other.example.com/mcp")
	has(t, "another endpoint without the token", p.text(), "Enter Bearer token again")
}

func TestTheGuideToAServerOnItsPageAndInTheAPI(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-50", "UIX-34")
	s := open(t)
	c := s.remote("docs", offering("read_page", map[string]any{"readOnlyHint": true}, object))
	b := s.signedIn(boss)
	path := base + "/tools/" + c.ID
	const start = "# Guide\r\n\r\n- One\r\n"
	longest := start + strings.Repeat("a", 8000-len(start)+strings.Count(start, "\r"))
	stored := strings.ReplaceAll(longest, "\r\n", "\n")
	p := b.submit(b.open(path), "Save and check", "note", longest+"a")
	_, shown, err := p.form("Save and check")
	s.Must(err)
	if p.Status != http.StatusBadRequest || shown.Get("note") != longest+"a" {
		t.Errorf("a note that is too long comes back with %d and %d characters", p.Status, len(shown.Get("note")))
	}
	has(t, "the page", p.text(), "The note must have at most 8000 printable characters.", "It is sent with every request in the channels that have this server. At most 8000 characters.")
	lacks(t, "the page", p.Body, `name="note" rows="14" maxlength`)
	p = b.submit(p, "Save and check", "note", longest)
	has(t, "the page", p.text(), "Saved.")
	saved, err := s.Settings.Connection(t.Context(), team, c.ID)
	s.Must(err)
	if saved.Note != stored {
		t.Errorf("stored are %d characters", len(saved.Note))
	}
	script, address := s.script(), api+"/tools/"+c.ID
	body := func(note string) string {
		raw, err := json.Marshal(map[string]string{"note": note})
		s.Must(err)
		return string(raw)
	}
	status, out := script.call("PUT", address, body(stored+"a"))
	if raw, _ := json.Marshal(out); status != http.StatusBadRequest || !strings.Contains(string(raw), "at most 8000") {
		t.Errorf("the API answers a note that is too long with %d %s", status, raw)
	}
	if got := at(script.must("PUT", address, body("# Short\n\n- One")), "instance", "note"); got != "# Short\n\n- One" {
		t.Errorf("the API stored %q", got)
	}
	other := b.open(base + "/tools/" + s.forge("Forge").ID)
	has(t, "another connection", other.Body, `name="note" rows="3" maxlength="500"`)
	has(t, "another connection", other.text(), "It is added to the descriptions of these tools. At most 500 characters.")
}

func TestTheLimitsOnThePages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-30", "MCP-33", "MCP-34", "MCP-35", "UIX-34")
	s := open(t)
	c := s.remote("docs", offering("read_page", map[string]any{"readOnlyHint": true}, object))
	b := s.signedIn(boss)
	p := b.submit(b.open(base+"/tools/"+c.ID), "Save permissions", "mode", "auto")
	limiting := func(p page_, path, calls string) page_ {
		t.Helper()
		return b.follow(b.send("POST", path, url.Values{"tool": {"read_page"}, "calls": {calls}}))
	}
	has(t, "the page", p.text(), "read_page 0 calls today, no limit")
	p = limiting(p, base+"/tools/"+c.ID+"/limit", "2")
	has(t, "the page", p.text(), "Daily limit of read_page set to 2.", "read_page 0 of 2 calls today")
	refused := func(path, calls string) {
		t.Helper()
		p := limiting(p, path, calls)
		if p.Status != http.StatusBadRequest || !strings.Contains(p.text(), "A daily limit is a whole number from 0 to 1000000") || p.fieldsOf(path).Get("calls") != calls {
			t.Errorf("%s: %d with %q in the field, %s", calls, p.Status, p.fieldsOf(path).Get("calls"), p.text())
		}
	}
	for _, wrong := range []string{"-1", "1,500", "1000001"} {
		refused(base+"/tools/"+c.ID+"/limit", wrong)
	}
	p = b.submit(b.open(alerts+"/tools"), "Save MCP servers", "server", c.ID)
	refused(alerts+"/servers/"+c.ID+"/limit", "1,500")
	has(t, "the channel", p.text(), "Saved.", "DOCS read_page 0 calls today, no limit")
	s.Settings.CountCall(t.Context(), c.ID, rig.Channel, "read_page")
	p = limiting(p, alerts+"/servers/"+c.ID+"/limit", "1")
	has(t, "the channel", p.text(), "read_page Used up 1 of 1 call today")
	p = limiting(p, alerts+"/servers/"+c.ID+"/limit", "0")
	has(t, "the channel", p.text(), "read_page Blocked 1 of 0 calls today")
	p = limiting(p, alerts+"/servers/"+c.ID+"/limit", " ")
	has(t, "the channel", p.text(), "Daily limit of read_page removed.", "read_page 1 call today, no limit")

	p = b.submit(b.open(base+"/tools/"+c.ID), "Save", "on", "true")
	has(t, "the page", p.text(), "New channels setting saved.")
	if now, err := s.Settings.Server(t.Context(), c); err != nil || !now.NewChannels {
		t.Errorf("new channels get it: %t, %v", now.NewChannels, err)
	}
	stale := b.open(alerts + "/tools")
	b.submit(stale, "Save MCP servers", "server", "")
	if p := b.submit(stale, "Save MCP servers"); p.Status != http.StatusConflict {
		t.Errorf("a save of an old page: %d %s", p.Status, p.text())
	}
	if got := s.channelsOf(c); len(got) != 0 {
		t.Errorf("used by %v", got)
	}
}

func (s *site) channelsOf(c settings.Connection) []string {
	s.T.Helper()
	now, err := s.Settings.Connection(s.T.Context(), team, c.ID)
	s.Must(err)
	return now.Channels
}

func TestAMemberChangesNothingOfAServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-34", "MCP-36")
	s := open(t)
	c := s.remote("docs", offering("read_page", map[string]any{"readOnlyHint": true}, object))
	other := s.remote("wiki", offering("read_page", map[string]any{"readOnlyHint": true}, object))
	one := s.forge("One")
	s.Must(rig.GiveServers(t.Context(), s.Settings, rig.Channel, c.ID))
	b := s.signedIn(worker)
	p := b.open(alerts + "/tools")
	has(t, "the channel", p.text(), "MCP servers", "DOCS "+onlyAdmins, "WIKI "+onlyAdmins)
	b.submit(p, "Save changes", "kind_forge", one.ID)
	if got := s.assigned(); got["forge"] != "One" || got["mcp"] != "DOCS" {
		t.Errorf("after a member saved the other tools: %v", got)
	}
	for _, forged := range []url.Values{{"was_" + other.ID: {""}, "kind_" + other.ID: {other.ID}}, {"was_" + c.ID: {c.ID}, "kind_" + c.ID: {""}}} {
		if p := b.send("POST", alerts+"/tools", forged); p.Status != http.StatusBadRequest {
			t.Errorf("a forged form is answered with %d", p.Status)
		}
	}
	if got := s.channelsOf(other); len(got) != 0 || len(s.channelsOf(c)) != 1 {
		t.Errorf("a member gave or took a server: %v", got)
	}
	has(t, "the server", b.shown(base+"/tools/"+c.ID), "Tool permissions", "read_page Read-only")
	server, before := base+"/tools/"+c.ID, s.latest().ID
	for path, form := range map[string]url.Values{
		server: {"label": {"Mine"}}, server + "/permissions": {"mode": {"auto"}, "seen": {"{}"}}, server + "/when-to-use": {"hint_read_page": {"Mine."}}, server + "/new-channels": {"on": {"true"}}, server + "/channel-members": {"on": {"true"}},
		server + "/limit": {"tool": {"read_page"}, "calls": {"0"}}, server + "/check": {}, server + "/enabled": {"enabled": {"false"}}, server + "/delete": {},
		alerts + "/servers": {"server": {other.ID}}, alerts + "/servers/" + c.ID + "/limit": {"tool": {"read_page"}, "calls": {"0"}},
	} {
		if p := b.send("POST", path, form); p.Status != http.StatusForbidden {
			t.Errorf("a member's POST to %s is answered with %d", path, p.Status)
		}
	}
	if now := s.latest(); now.ID != before {
		t.Errorf("a member changed something: %+v", now)
	}
}

func (p page_) fieldsOf(action string) url.Values {
	for _, f := range formTag.FindAllStringSubmatch(p.Body, -1) {
		if attributes(f[1])["action"] == action {
			return fields(f[2])
		}
	}
	return nil
}

const (
	saveServers = "Save MCP servers"
	onlyAdmins  = "Only administrators can add or remove this server."
)

func openToMembers(t *testing.T, b *browser, c settings.Connection, on bool) {
	t.Helper()
	path, form := base+"/tools/"+c.ID+"/channel-members", url.Values{}
	if on {
		form.Set("on", "true")
	}
	p := b.follow(b.send(http.MethodPost, path, form))
	has(t, "the page of the server", p.text(), "Channel members setting saved.", "Channel members can add this server")
	if got := p.fieldsOf(path).Get("on"); (got == "true") != on {
		t.Errorf("the page of the server shows the switch as %q", got)
	}
}

func TestMembersOfAChannelAddAServerOpenedToThem(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-34", "MCP-43", "MCP-45", "UIX-9")
	s := open(t)
	docs, wiki := s.remote("docs"), s.remote("wiki")
	chief, b := s.signedIn(boss), s.colleague()
	p := b.open(alerts + "/tools")
	has(t, "the page without an open server", p.text(), "DOCS "+onlyAdmins, "WIKI "+onlyAdmins)
	lacks(t, "the page without an open server", p.text(), saveServers)

	openToMembers(t, chief, docs, true)
	p = b.open(alerts + "/tools")
	has(t, "the page of a member", p.text(), "DOCS WIKI "+onlyAdmins)
	p = b.submit(p, saveServers, "server", docs.ID)
	has(t, "the page of a member", p.text(), "Saved. New answers use it.")
	if c := s.latest(); len(s.channelsOf(docs)) != 1 || c.Actor != "sso:colleague@example.com" || c.Action != "tool.assignments" {
		t.Errorf("used by %v, recorded %+v", s.channelsOf(docs), c)
	}
	_, form, err := p.form(saveServers)
	s.Must(err)
	form["server"] = []string{docs.ID, wiki.ID}
	b.send(http.MethodPost, alerts+"/servers", form)
	if got := s.channelsOf(wiki); len(got) != 0 {
		t.Errorf("a member gave a server that is not open to %v", got)
	}

	s.Must(rig.GiveServers(t.Context(), s.Settings, rig.Channel, docs.ID, wiki.ID))
	stale := b.open(alerts + "/tools")
	openToMembers(t, chief, wiki, true)
	p = b.submit(stale, saveServers)
	has(t, "the page after a server was opened", p.text(), "The MCP servers of this channel changed in the meantime.")
	if p.Status != http.StatusConflict || len(s.channelsOf(wiki)) != 1 || len(p.fieldsOf(alerts + "/servers")["server"]) != 2 {
		t.Errorf("a save of the page before a server was opened: %d, used by %v, shown are %v", p.Status, s.channelsOf(wiki), p.fieldsOf(alerts+"/servers"))
	}
	s.failing("conversations.info")
	failed := b.submit(stale, saveServers)
	s.Slack.SetFault(nil)
	if again := b.submit(failed, saveServers); failed.Status != http.StatusBadGateway || again.Status != http.StatusConflict || len(s.channelsOf(wiki)) != 1 {
		t.Errorf("the same save when Slack failed at first: %d, then %d, used by %v", failed.Status, again.Status, s.channelsOf(wiki))
	}
	b.submit(p, saveServers, "server", "")
	if len(s.channelsOf(docs))+len(s.channelsOf(wiki)) != 0 {
		t.Error("a member cannot take the servers away")
	}

	b.submit(b.open(alerts+"/tools"), saveServers, "server", docs.ID)
	openToMembers(t, chief, docs, false)
	openToMembers(t, chief, wiki, false)
	p = b.open(alerts + "/tools")
	has(t, "the page after the switch was turned off", p.text(), "DOCS "+onlyAdmins)
	lacks(t, "the page after the switch was turned off", p.text(), saveServers)
	if len(s.channelsOf(docs)) != 1 {
		t.Error("turning the switch off took the server away from the channel")
	}
}

func TestWhoAddsAServerOpenedToMembers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-44", "UIX-42", "UIX-34")
	s := open(t)
	docs := s.remote("docs")
	s.Must(s.Settings.OpenToMembers(t.Context(), "test", team, docs.ID, true))
	b, withPassword := s.colleague(), s.signedIn(worker)
	page := b.open(alerts + "/tools")
	_, form, err := page.form(saveServers)
	s.Must(err)
	form.Set("server", docs.ID)
	before := s.latest().ID
	refused := func(what string, b *browser, status int, why string) {
		t.Helper()
		p := b.open(alerts + "/tools")
		has(t, what, p.text(), "DOCS", why)
		lacks(t, what, p.text(), saveServers, onlyAdmins)
		if p := b.send(http.MethodPost, alerts+"/servers", form); p.Status != status || !strings.Contains(p.text(), why) {
			t.Errorf("%s: a save answers %d %s", what, p.Status, p.text())
		}
		if now := s.latest(); now.ID != before {
			t.Errorf("%s: something was changed: %+v", what, now)
		}
	}
	const (
		inside  = "Only members of this channel can change its MCP servers. "
		noGuest = "Only full members of the Slack workspace can add or remove MCP servers, not Slack guests."
	)
	refused("a password account", withPassword, http.StatusForbidden, inside+"Your account has a password and no e-mail address")
	account := fakeslack.User{ID: rig.Colleague, Name: "colleague", Email: "colleague@example.com"}
	guest, limited := account, account
	guest.Guest, limited.Flags = true, map[string]any{"is_ultra_restricted": true}
	for what, user := range map[string]fakeslack.User{"a guest": guest, "a guest of a single channel": limited} {
		s.Slack.AddUser(user)
		refused(what, b, http.StatusForbidden, noGuest)
	}
	s.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague"})
	refused("somebody without an account in Slack", b, http.StatusForbidden, inside+"No Slack account in this workspace has your e-mail address.")
	s.Slack.AddUser(account)
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
	refused("somebody who left", b, http.StatusForbidden, inside+"You are not in it.")
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester, rig.Colleague)
	s.Slack.SetShared(rig.Channel, true)
	refused("in a shared channel", b, http.StatusForbidden, "Only administrators can add or remove MCP servers in a channel shared beyond the workspace.")
	s.Slack.SetShared(rig.Channel, false)
	for method, why := range map[string]string{
		"users.lookupByEmail":   inside + "Slack does not say whether you are one (missing_scope). Try again later.",
		"conversations.members": inside + "Slack does not say whether you are one (missing_scope). Try again later.",
		"conversations.info":    "Slack answers with an error (missing_scope). Try again later.",
	} {
		s.failing(method)
		refused("while "+method+" fails", b, http.StatusBadGateway, why)
	}

	p := b.submit(page, saveServers, "server", docs.ID)
	if got := p.fieldsOf(alerts + "/servers").Get("server"); p.Status != http.StatusBadGateway || got != docs.ID {
		t.Errorf("a save while Slack fails answers %d and keeps %q", p.Status, got)
	}
	s.Slack.SetFault(nil)
	if p = b.submit(p, saveServers); p.Status != http.StatusOK || len(s.channelsOf(docs)) != 1 {
		t.Errorf("the same once Slack answers: %d %s", p.Status, p.text())
	}
}
