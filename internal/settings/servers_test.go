package settings_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/internal/settings"
	"lumi/internal/spec"
)

var remote = settings.Kind{
	Name: settings.Remote, Title: "MCP server",
	Fields: []settings.Field{
		{Name: "slug", Label: "Slug", Fixed: true},
		{Name: "endpoint", Label: "Address", Renews: true},
		{Name: "token", Label: "Bearer token", Secret: true, Optional: true},
	},
}

func (b bench) server(slug string) settings.Connection {
	b.Helper()
	label := strings.ToUpper(slug)
	c, err := b.SaveConnection(b.Context(), admin, team, "", remote, settings.Edit{Label: &label, Settings: map[string]any{"slug": slug, "endpoint": "https://mcp.example.com/" + slug}, Credential: settings.Credential{"token": "synthetic-token"}})
	b.must(err)
	return c
}

func found(name string, class settings.Class, hash string) settings.FoundTool {
	return settings.FoundTool{Name: name, Class: class, Hash: hash, Input: json.RawMessage(`{"type":"object"}`)}
}

func (b bench) listed(c settings.Connection, tools ...settings.FoundTool) {
	b.Helper()
	b.must(b.ListTools(b.Context(), c, tools))
}

func (b bench) look(c settings.Connection) (s settings.Server, offered string) {
	b.Helper()
	s, err := b.Server(b.Context(), c)
	b.must(err)
	for _, t := range s.Tools {
		if s.Offers(t) {
			offered += t.Name + " "
		}
	}
	return s, strings.TrimSpace(offered)
}

func (b bench) permit(c settings.Connection, auto bool, picked ...string) error {
	b.Helper()
	s, _ := b.look(c)
	p := settings.Permissions{Auto: auto, Picked: picked, Seen: map[string]string{}}
	for _, t := range s.Tools {
		p.Seen[t.Name] = s.Shown(t)
	}
	return b.SavePermissions(b.Context(), admin, team, c.ID, p)
}

func (b bench) lastChange() settings.Change {
	b.Helper()
	all, err := b.Changes(b.Context(), 1)
	b.must(err)
	return all[0]
}

func TestAServerIsOnePlaceWithOneSlug(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-1", "MCP-3")
	b := newBench(t)
	c := b.server("handbook")
	label := "Twin"
	_, err := b.SaveConnection(t.Context(), admin, team, "", remote, settings.Edit{Label: &label, Settings: map[string]any{"slug": "handbook", "endpoint": "https://mcp.example.com/"}})
	b.refused(err, `already has an MCP server with the slug "handbook"`)
	save := func(given map[string]any, token string) error {
		_, err := b.SaveConnection(t.Context(), admin, team, c.ID, remote, settings.Edit{Settings: given, Credential: settings.Credential{"token": token}})
		return err
	}
	b.refused(save(map[string]any{"slug": "other"}, "synthetic-again"), "Slug stays as it was added.")
	b.refused(save(map[string]any{"endpoint": "https://elsewhere.example.com/"}, " "), "Enter Bearer token again: Address changed")

	b.listed(c, found("a", settings.Unmarked, "one"), found("b", settings.ReadOnly, "two"))
	b.must(b.SaveHints(t.Context(), admin, team, c.ID, map[string]string{"a": "For a."}))
	b.must(b.permit(c, true))
	b.must(save(nil, "synthetic-renewed"))
	if s, _ := b.look(c); !s.Auto || len(s.Tools) != 2 {
		t.Errorf("after a new token: %+v", s)
	}
	b.must(save(map[string]any{"endpoint": "https://elsewhere.example.com/"}, "synthetic-again"))
	if s, _ := b.look(c); s.Auto || s.Listed || len(s.Tools) != 0 {
		t.Errorf("after a new address: %+v", s)
	}
	b.listed(c, found("old", settings.ReadOnly, "one"))
	if s, _ := b.look(c); len(s.Tools) != 0 {
		t.Errorf("a list from the old address came in: %+v", s)
	}
}

func TestWhichToolsAServerMayOffer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-12", "MCP-14", "MCP-15", "MCP-18")
	b := newBench(t)
	c := b.server("handbook")
	read, plain, named, blocked := found("read", settings.ReadOnly, "1"), found("plain", settings.Unmarked, "2"), found("run_query", settings.NameBlocked, "3"), found("drop", settings.Blocked, "")
	b.listed(c, read, plain, named, blocked)
	offers := func(want string) {
		t.Helper()
		_, got := b.look(c)
		b.equal("offered", got, want)
	}
	offers("")
	b.refused(b.permit(c, false, "drop"), `"drop" cannot be selected`)
	b.refused(b.permit(c, true, "plain"), `"plain" cannot be selected`)
	b.must(b.permit(c, false, "plain", "run_query"))
	offers("plain run_query")
	if change := b.lastChange(); change.Action != "mcp.update" || !strings.Contains(string(change.Detail), `"nameBlockedAllowed": ["run_query"]`) || !strings.Contains(string(change.Detail), `"allowed": ["plain", "run_query"]`) {
		t.Errorf("the record says %s", change.Detail)
	}
	plain.Hash = "changed"
	b.listed(c, read, plain, named, blocked)
	offers("run_query")
	b.must(b.permit(c, false, "plain"))
	offers("plain")

	b.must(b.permit(c, true, "read"))
	offers("read")
	later := found("later", settings.ReadOnly, "4")
	b.listed(c, read, plain, named, blocked, later)
	offers("later read")
	b.must(b.permit(c, true, "later"))
	offers("later")
	b.listed(c, later)
	b.listed(c, read, later)
	offers("later")
	b.must(b.permit(c, false))
	offers("")
	b.must(b.permit(c, true, "later", "read"))
	offers("later read")
}

func TestWhatChangesTheRevisionOfAServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-37")
	server := settings.Connection{ID: "con_1", Version: 1, Label: "Docs", Enabled: true}
	before := server.Revision(settings.Server{})
	for name, change := range map[string]func(c *settings.Connection){
		"the label": func(c *settings.Connection) { c.Label = "Wiki" },
		"the note":  func(c *settings.Connection) { c.Note = "Ask it first." },
		"on or off": func(c *settings.Connection) { c.Enabled = false },
	} {
		changed := server
		change(&changed)
		if changed.Revision(settings.Server{}) == before {
			t.Errorf("%s changed and the revision did not", name)
		}
	}
}

func TestNewsOfAServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-16", "MCP-17")
	b := newBench(t)
	c := b.server("handbook")
	a, z := found("a", settings.Unmarked, "1"), found("z", settings.Unmarked, "2")
	news := func(want ...string) {
		t.Helper()
		s, _ := b.look(c)
		b.equal("news", s.News(), want)
	}
	b.listed(c, a, z)
	news()
	b.must(b.permit(c, false, "a", "z"))
	page, _ := b.look(c)
	seen := settings.Permissions{Seen: map[string]string{}, Picked: []string{"a", "z"}}
	for _, tool := range page.Tools {
		seen.Seen[tool.Name] = page.Shown(tool)
	}
	b.listed(c, a, z, found("m", settings.ReadOnly, "3"))
	news("m is new")
	b.must(b.SavePermissions(t.Context(), admin, team, c.ID, seen))
	news("m is new")
	b.must(b.permit(c, false, "a", "z"))
	news()
	a.Hash = "other"
	b.listed(c, a)
	news("a changed, review before use", "z disappeared")
	b.refused(b.SavePermissions(t.Context(), admin, team, c.ID, seen), "changed in the meantime")
	b.must(b.permit(c, false))
	news()
	b.listed(c, a)
	s, _ := b.look(c)
	b.equal("tools kept", len(s.Tools), 1)
}

func TestAnOlderPageDoesNotUndoWhatAColleagueChose(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-17")
	b := newBench(t)
	c := b.server("handbook")
	read, remove := found("read", settings.ReadOnly, "1"), found("delete", settings.NameBlocked, "2")
	older := func(auto bool, picked ...string) settings.Permissions {
		p := settings.Permissions{Auto: auto, Picked: picked, Seen: map[string]string{}}
		s, _ := b.look(c)
		for _, tool := range s.Tools {
			p.Seen[tool.Name] = s.Shown(tool)
		}
		return p
	}
	overtaken := func(p settings.Permissions, offered string) {
		t.Helper()
		b.refused(b.SavePermissions(t.Context(), admin, team, c.ID, p), "changed in the meantime")
		_, got := b.look(c)
		b.equal("offered", got, offered)
	}
	b.listed(c, read, remove)
	b.must(b.permit(c, false, "read", "delete"))
	page := older(false, "read", "delete")
	b.must(b.permit(c, false, "read"))
	overtaken(page, "read")

	page = older(false, "read")
	b.listed(c, read, remove, found("later", settings.ReadOnly, "3"))
	b.must(b.permit(c, false, "read", "later"))
	overtaken(page, "later read")

	b.must(b.permit(c, true, "read", "later"))
	page = older(true, "read", "later")
	b.must(b.permit(c, true, "read"))
	overtaken(page, "read")

	b.must(b.permit(c, true, "read", "later"))
	page = older(true, "read")
	b.must(b.permit(c, false))
	overtaken(page, "")
}

func TestTheGuideToAServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-50", "SET-23")
	b := newBench(t)
	c := b.server("handbook")
	const start = "# Guide\n\n- One  <b>\n\t- Two\n\n"
	longest := start + strings.Repeat("ä", 8000-len(start))
	typed := " " + strings.ReplaceAll(longest, "\n", "\r\n") + "\r\n"
	saved, err := b.SaveConnection(t.Context(), admin, team, c.ID, remote, settings.Edit{Note: &typed})
	b.must(err)
	b.equal("the note", saved.Note, longest)
	for note, words := range map[string]string{longest + "ä": "at most 8000", "a\x00b": "printable"} {
		_, err := b.SaveConnection(t.Context(), admin, team, c.ID, remote, settings.Edit{Note: &note})
		b.refused(err, words)
	}
	saved, err = b.Connection(t.Context(), team, c.ID)
	b.must(err)
	b.equal("the note after a refusal", saved.Note, longest)
}

func TestTextsForTheAssistant(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-20", "MCP-21", "MCP-40")
	b := newBench(t)
	c := b.server("handbook")
	b.listed(c, found("a", settings.Unmarked, "1"), found("z", settings.Unmarked, "2"))
	b.must(b.SaveHints(t.Context(), admin, team, c.ID, map[string]string{"a": " For\n a  topic. ", "z": ""}))
	b.refused(b.SaveHints(t.Context(), admin, team, c.ID, map[string]string{"z": strings.Repeat("ä", 301)}), "at most 300 characters")
	b.refused(b.SaveHints(t.Context(), admin, team, c.ID, map[string]string{"y": "x"}), `does not offer "y"`)
	b.listed(c, found("z", settings.Unmarked, "2"))
	s, _ := b.look(c)
	if a, _ := s.Tool("a"); a.Hint != "For a topic." || a.Listed {
		t.Errorf("got %+v", a)
	}
	b.must(b.SaveHints(t.Context(), admin, team, c.ID, map[string]string{"a": ""}))
	b.listed(c, found("z", settings.Unmarked, "2"))
	if s, _ := b.look(c); len(s.Tools) != 1 {
		t.Errorf("a gone tool without a text stays: %+v", s.Tools)
	}
}

func (b bench) count(c settings.Connection, channel, tool string) (undo func() error, reached *settings.LimitReached) {
	b.Helper()
	back, err := b.CountCall(b.Context(), c.ID, channel, tool)
	if !errors.As(err, &reached) {
		b.must(err)
	}
	return func() error { return back(b.Context()) }, reached
}

func TestDailyLimits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-30", "MCP-31", "MCP-32", "MCP-33", "MCP-42")
	b := newBench(t)
	now := time.Date(2026, 12, 23, 23, 59, 0, 0, time.UTC)
	b.Now = func() time.Time { return now }
	c := b.server("handbook")
	const second = "C0123456780"
	b.turnOn(channel)
	b.turnOn(second)
	b.listed(c, found("query", settings.Unmarked, "1"))
	limit := func(channel, tool string, most int) error {
		return b.SetLimit(t.Context(), admin, team, c.ID, channel, tool, &most)
	}
	b.refused(limit("", "typo", 1), `does not offer "typo"`)
	b.refused(limit("", "query", -1), "whole number from 0 to 1000000")
	allowed := func(channel string) {
		t.Helper()
		if _, reached := b.count(c, channel, "query"); reached != nil {
			t.Errorf("%v", reached)
		}
	}
	refused := func(channel, want string) {
		t.Helper()
		if _, reached := b.count(c, channel, "query"); reached == nil || !strings.HasPrefix(reached.Error(), want) {
			t.Errorf("got %v, want %s", reached, want)
		}
	}
	allowed(channel)
	b.must(limit(channel, "query", 2))
	b.must(limit("", "query", 3))
	if change := b.lastChange(); change.Action != "workspace.mcpLimit" || !strings.Contains(string(change.Detail), `"calls per day": {"to": 3, "from": null}`) {
		t.Errorf("the record says %s %s", change.Action, change.Detail)
	}
	allowed(channel)
	refused(channel, "The daily limit for this channel of 2 calls of this tool is reached. It resets at 2026-12-24T00:00:00Z")
	undo, _ := b.count(c, second, "query")
	refused(second, "The daily limit for the workspace of 3 calls")
	refused(channel, "The daily limit for this channel of 2")
	b.must(undo())
	allowed(second)

	shown := func(channel string) string {
		t.Helper()
		all, err := b.Limits(t.Context(), c.ID, channel)
		b.must(err)
		out := ""
		for _, l := range all {
			most := "no limit"
			if l.Most != nil {
				most = fmt.Sprint(*l.Most)
			}
			out += fmt.Sprintf("%s %d of %s;", l.Tool, l.Calls, most)
		}
		return out
	}
	b.equal("workspace", shown(""), "query 3 of 3;")
	b.equal("channel", shown(channel), "query 2 of 2;")
	b.equal("another channel", shown(second), "query 1 of no limit;")
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	b.equal("channel after its reset", shown(channel), "query 2 of no limit;")
	b.equal("workspace after the reset", shown(""), "query 3 of 3;")

	now = now.Add(time.Minute)
	b.equal("the next day", shown(""), "query 0 of 3;")
	allowed(second)
	b.must(limit("", "query", 0))
	refused(second, "An administrator blocked this tool for the workspace")
	b.must(b.SetLimit(t.Context(), admin, team, c.ID, "", "query", nil))
	allowed(second)
	now = now.AddDate(0, 0, 30)
	b.listed(c, found("query", settings.Unmarked, "1"))
	now = now.AddDate(0, 0, -30)
	b.equal("kept for 30 days", shown(""), "query 2 of no limit;")
	now = now.AddDate(0, 0, 31)
	b.listed(c, found("query", settings.Unmarked, "1"))
	now = now.AddDate(0, 0, -31)
	b.equal("forgotten after them", shown(""), "")
}

func TestTwoCallsCannotShareTheLastOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-31")
	b := newBench(t)
	c := b.server("handbook")
	b.listed(c, found("query", settings.Unmarked, "1"))
	most := 5
	b.must(b.SetLimit(t.Context(), admin, team, c.ID, "", "query", &most))
	var wait sync.WaitGroup
	var mu sync.Mutex
	sent := 0
	for i := range 12 {
		wait.Go(func() {
			_, err := b.CountCall(t.Context(), c.ID, fmt.Sprint(i), "query")
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				sent++
			}
		})
	}
	wait.Wait()
	b.equal("calls under a limit of 5", sent, 5)
}

func TestACallWhileItsServerIsSaved(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-31")
	b := newBench(t)
	c := b.server("handbook")
	b.listed(c, found("query", settings.Unmarked, "1"))
	saving, err := b.db.Begin(t.Context())
	b.must(err)
	defer saving.Rollback(context.Background())
	lock := func(sql string) {
		t.Helper()
		_, err := saving.Exec(t.Context(), sql, c.ID)
		b.must(err)
	}
	lock("select 1 from connections where id = $1 for update")
	counted := make(chan error, 1)
	go func() {
		_, err := b.CountCall(context.Background(), c.ID, channel, "query")
		counted <- err
	}()
	b.awaitLock()
	lock("select 1 from mcp_servers where connection_id = $1 for update")
	b.must(saving.Commit(t.Context()))
	b.must(<-counted)
}

func (b bench) give(ids ...string) error {
	b.Helper()
	_, mark, err := b.ServersOf(b.Context(), team, channel)
	b.must(err)
	return b.AssignServers(b.Context(), admin, team, channel, mark, ids)
}

func TestServersOpenToTheMembersOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-34", "MCP-43", "MCP-45")
	b := newBench(t)
	opened, closed, other := b.server("opened"), b.server("closed"), b.server("other")
	b.turnOn(channel)
	seen := func() string {
		t.Helper()
		_, mark, err := b.OpenServersOf(t.Context(), team, channel)
		b.must(err)
		return mark
	}
	save := func(mark string, ids ...string) error {
		return b.AssignOpenServers(t.Context(), "sso:colleague@example.com", team, channel, mark, ids)
	}
	b.must(save(seen(), opened.ID, closed.ID, other.ID))
	b.equal("servers before an administrator opened one", b.tools(channel), []string{})

	version := opened.Version
	b.must(b.OpenToMembers(t.Context(), admin, team, opened.ID, true))
	if c := b.lastChange(); c.Action != "mcp.update" || c.Target != opened.ID || !strings.Contains(string(c.Detail), `"channel members": true`) {
		t.Errorf("the record says %s %s %s", c.Action, c.Target, c.Detail)
	}
	if now, _ := b.Connection(t.Context(), team, opened.ID); now.Version != version {
		t.Errorf("the switch asks for a new check")
	}
	b.must(b.give(closed.ID))
	b.must(save(seen(), opened.ID, other.ID))
	b.equal("after a member gave two and left one out", b.tools(channel), []string{"mcp CLOSED", "mcp OPENED"})
	if c := b.lastChange(); c.Actor != "sso:colleague@example.com" || c.Action != "tool.assignments" {
		t.Errorf("recorded %+v", c)
	}
	b.must(save(seen()))
	b.equal("after a member took all away", b.tools(channel), []string{"mcp CLOSED"})

	stale := seen()
	b.must(b.OpenToMembers(t.Context(), admin, team, closed.ID, true))
	b.refused(save(stale, opened.ID), "changed in the meantime")
	b.equal("servers after one was opened since the page was shown", b.tools(channel), []string{"mcp CLOSED"})
	stale = seen()
	b.must(b.OpenToMembers(t.Context(), admin, team, opened.ID, false))
	b.refused(save(stale, opened.ID, closed.ID), "changed in the meantime")
	b.must(b.give(closed.ID, other.ID))
	b.must(b.OpenToMembers(t.Context(), admin, team, closed.ID, false))
	b.equal("servers after the last one was closed", b.tools(channel), []string{"mcp CLOSED", "mcp OTHER"})
}

func TestTheServersOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-34", "MCP-35", "SET-17")
	b := newBench(t)
	first, second := b.server("first"), b.server("second")
	b.turnOn(channel)
	b.equal("tools of a new channel", b.tools(channel), []string{})
	b.must(b.give(first.ID, second.ID))
	b.equal("tools", b.tools(channel), []string{"mcp FIRST", "mcp SECOND"})
	_, err := b.Assign(t.Context(), admin, team, channel, map[string]string{first.ID: second.ID})
	b.refused(err, "has no")
	_, err = b.Assign(t.Context(), admin, team, channel, map[string]string{"mcp": second.ID})
	b.refused(err, "has no mcp connection")
	_, err = b.Assign(t.Context(), admin, team, channel, map[string]string{first.ID: ""})
	b.refused(err, "in a list of their own")
	_, mark, err := b.ServersOf(t.Context(), team, channel)
	b.must(err)
	b.must(b.AssignServers(t.Context(), admin, team, channel, mark, []string{second.ID}))
	b.equal("tools after one was taken away", b.tools(channel), []string{"mcp SECOND"})
	b.refused(b.AssignServers(t.Context(), admin, team, channel, mark, nil), "changed in the meantime")

	b.must(b.GiveToNewChannels(t.Context(), admin, team, first.ID, true))
	b.turnOn("C0123456780")
	b.equal("tools of a later channel", b.tools("C0123456780"), []string{"mcp FIRST"})
	b.must(b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: "C0123456781", Name: "partners", Shared: true}))
	b.equal("tools of a shared channel", b.tools("C0123456781"), []string{})

	var many []string
	for i := range 16 {
		many = append(many, b.server(fmt.Sprintf("s%d", i)).ID)
	}
	b.refused(b.give(append(many, second.ID)...), "at most 16 MCP servers")
	b.equal("tools after too many", b.tools(channel), []string{"mcp SECOND"})
	for _, id := range many[:15] {
		b.must(b.GiveToNewChannels(t.Context(), admin, team, id, true))
	}
	b.refused(b.GiveToNewChannels(t.Context(), admin, team, many[15], true), "at most 16 MCP servers")
	b.turnOn("C0123456782")
	b.equal("servers of a channel that gets as many as it can have", len(b.tools("C0123456782")), 16)
}
