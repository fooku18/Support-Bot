package legacy_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemcp"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	searchInput  = `{"type":"object","title":"Search → <docs> & more","required":["query"],"properties":{"query":{"type":"string","minLength":1},"confirmed":{"type":"boolean"},"limit":{"type":"number","default":1.0,"maximum":1e21}}}`
	searchOutput = `{"type":"object","properties":{"hits":{"type":"array"}}}`
	listInput    = `{"type":"object","properties":{"id":{"type":"string"}}}`

	oldHashOfSearch = "ce1c72591ab4447c0095573bd6909e673445cabb73d44ad05a413be7bbc96abb"
	oldHashOfList   = "b3e265de605bd8c4b7a4fa9f1845115efd663a52a199b5341d3597249ebd6fa0"
)

func (b *bench) server(label string) settings.Connection {
	b.Helper()
	all, err := b.store().Connections(b.Context(), team)
	b.must(err)
	for _, c := range all {
		if c.Kind == settings.Remote && c.Label == label {
			return c
		}
	}
	b.Fatalf("no MCP server %s", label)
	return settings.Connection{}
}

func (b *bench) remote(c settings.Connection, web *http.Client) (tool.Integration, settings.Credential) {
	b.Helper()
	held, err := b.store().Open(c)
	b.must(err)
	return remotemcp.Integration(b.store(), web, slog.New(slog.DiscardHandler)), held
}

func (b *bench) check(c settings.Connection, web *http.Client) error {
	b.Helper()
	kind, held := b.remote(c, web)
	return kind.Probe(b.Context(), c, held)
}

func (b *bench) offers(c settings.Connection) (offered, news string) {
	b.Helper()
	s, err := b.store().Server(b.Context(), c)
	b.must(err)
	for _, t := range s.Tools {
		if s.Offers(t) {
			offered += t.Name + " "
		}
	}
	return strings.TrimSpace(offered), strings.Join(s.News(), ", ")
}

func TestServers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-29")
	both(t, func(b *bench) {
		b.change(
			`update mcp_servers set created_at = 1700000000000, allowed_json = '[{"name":"list_docs","schemaHash":"changed"},{"name":"old_search","schemaHash":"`+oldHashOfList+`"},{"name":"search_docs","schemaHash":"`+oldHashOfSearch+`"}]' where slug = 'docs'`,
			`update mcp_server_status set report_json = '{"configRevision":1,"ready":true,"detail":null,"checks":{},"inventory":[{"name":"search_docs","classification":"read_only","reason":null,"schemaHash":"`+oldHashOfSearch+`","inputSchemaBytes":40},
				{"name":"delete_draft","classification":"name_blocked","reason":null,"schemaHash":"`+oldHashOfList+`","inputSchemaBytes":40},{"name":"list_docs","classification":"read_only","reason":null,"schemaHash":"`+oldHashOfList+`","inputSchemaBytes":40},
				{"name":"new_docs","classification":"unannotated","reason":null,"schemaHash":"`+oldHashOfList+`","inputSchemaBytes":40},{"name":"drop_all","classification":"blocked","reason":"destructive","schemaHash":null,"inputSchemaBytes":40}]}'`,
			`update mcp_reviewed_inventory set names_json = '["delete_draft","drop_all","list_docs","search_docs"]'`,
			`update mcp_servers set mode = 'auto', denied_json = '["list_items"]', when_to_use_json = '{"find_item":"Questions about an item."}' where slug = 'shop'`,
		)
		b.run()
		docs := b.server("Docs")
		b.same("servers", b.rows("select label, created_at < '2024-01-01', auto, new_channels, for_members from connections join mcp_servers on connection_id = id order by label"), "Docs|true|false|true|false\nShop|false|true|false|false")
		b.same("tools of a server that never answered", b.rows("select name, class, listed, new, denied, hint from mcp_tools where connection_id = $1 order by name", b.server("Shop").ID),
			"find_item|unannotated|false|false|false|Questions about an item.\nlist_items|read_only|false|false|true|")

		const news = "list_docs changed, review before use, new_docs is new, old_search disappeared"
		offered, before := b.offers(docs)
		b.same("offered before the server listed its tools", offered, "")
		b.same("the news as they were", before, news)
		reads := func(name, input, output string) fakemcp.Tool {
			return fakemcp.Tool{Name: name, InputSchema: json.RawMessage(input), OutputSchema: json.RawMessage(output), Annotations: map[string]any{"readOnlyHint": true}}
		}
		web := fakehost.New(b.T, fakemcp.New("synthetic-mcp-bearer", reads("search_docs", searchInput, searchOutput), reads("list_docs", listInput, ""), reads("new_docs", listInput, "")))
		kind, held := b.remote(docs, web)
		shared, err := kind.Together(b.Context(), []tool.Opened{{Connection: docs, Credential: held}})
		b.must(err)
		b.says(shared.System, "- docs (Docs): it has not listed its tools yet, so it cannot be used at the moment")

		b.must(b.check(docs, web))
		offered, after := b.offers(docs)
		b.same("offered without a new review", offered, "search_docs")
		b.same("the news after the first list", after, news)
		b.same("the tool", b.rows("select confirms, hint, input->'properties'->'query'->>'minLength' from mcp_tools where name = 'search_docs'"), "true|Questions about the product.|1")
	})
}

func TestServersOpenToMembers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-29", "IMP-21")
	both(t, func(b *bench) {
		b.change(
			"insert into schema_migrations (id, applied_at) values ('0032-mcp-members-can-assign', 1)",
			"alter table mcp_servers add column members_can_assign integer not null default 0 check (members_can_assign in (0, 1))",
			"update mcp_servers set members_can_assign = 1 where slug = 'shop'",
		)
		b.hides(b.run(), "0032")
		b.same("servers", b.rows("select label, for_members from connections join mcp_servers on connection_id = id order by label"), "Docs|false\nShop|true")
	})
}

func TestASaveBeforeTheFirstList(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-29")
	both(t, func(b *bench) {
		b.change(`update mcp_servers set allowed_json = '[{"name":"search_docs","schemaHash":"`+oldHashOfSearch+`"}]' where slug = 'docs'`, "delete from mcp_server_status")
		b.run()
		docs := b.server("Docs")
		s, err := b.store().Server(b.Context(), docs)
		b.must(err)
		p := settings.Permissions{Seen: map[string]string{}, Picked: []string{"search_docs"}}
		for _, t := range s.Tools {
			p.Seen[t.Name] = s.Shown(t)
		}
		b.must(b.store().SavePermissions(b.Context(), "casey", team, docs.ID, p))
		tool := fakemcp.Tool{Name: "search_docs", InputSchema: json.RawMessage(searchInput), OutputSchema: json.RawMessage(searchOutput)}
		b.must(b.check(docs, fakehost.New(b.T, fakemcp.New("synthetic-mcp-bearer", tool))))
		offered, _ := b.offers(docs)
		b.same("offered after a save while the old store knew no list", offered, "search_docs")
	})
}

func TestSigningInWithAnOldClient(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-29")
	both(t, func(b *bench) {
		b.run()
		server := fakemcp.New("synthetic-access-token", fakemcp.Tool{Name: "find_item", InputSchema: json.RawMessage(listInput)})
		web := fakehost.New(b.T, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id, secret, _ := r.BasicAuth()
			switch {
			case r.Host+r.URL.Path != "shop.example.com/token":
				server.ServeHTTP(w, r)
			case id != "lumi" || secret != "synthetic-client-secret":
				w.WriteHeader(http.StatusUnauthorized)
			default:
				fmt.Fprint(w, `{"access_token":"synthetic-access-token","token_type":"Bearer","expires_in":3600}`)
			}
		}))
		shop := b.server("Shop")
		b.must(b.check(shop, web))
		b.same("its tools", b.rows("select name, listed from mcp_tools where connection_id = $1", shop.ID), "find_item|true")
	})
}

func TestTheSwitchOfAllServers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-31")
	both(t, func(b *bench) {
		b.change("update mcp_settings set enabled = 0")
		b.says(b.run(), "- Turn on the MCP servers that channels may use, each on its page. The switch for all of them was off in the TypeScript version, so they come over turned off.")
		b.same("what is on", b.rows("select kind, enabled from connections where kind in ('mcp', 'gitlab') order by kind"), "gitlab|true\nmcp|false\nmcp|false")
	})
}

func TestMoreServersThanANewChannelGets(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-32")
	both(t, func(b *bench) {
		for n := range 16 {
			b.change(fmt.Sprintf(`insert into mcp_servers (id, team_id, slug, label, endpoint, mode, allowed_json, denied_json, endpoint_revision, grant_generation, config_revision, created_at, updated_at, created_by, updated_by, give_to_new_channels)
				select id || '-%[1]d', team_id, 'more%[1]d', 'More %[1]d', endpoint, mode, '[]', '[]', 1, 1, 1, created_at + 1000 + %[1]d, updated_at, created_by, updated_by, 1 from mcp_servers where slug = 'docs'`, n))
		}
		b.says(b.run(), `- "Give to new channels" of the MCP server "More 15" in Example: a new channel gets at most 16 MCP servers.`)
		b.same("servers without it", b.rows("select label from connections join mcp_servers on connection_id = id where not new_channels order by label"), "More 15\nShop")
	})
}

func TestDailyLimits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-30")
	both(t, func(b *bench) {
		b.change("update mcp_usage set calls = 9, day = '" + time.Now().UTC().Format(time.DateOnly) + "'")
		b.says(b.run(), "- 2 daily limits of MCP tools.", "- 9 calls of MCP tools in the last 30 days.")
		docs := b.server("Docs").ID
		for channel, most := range map[string]int{"": 100, alerts: 10} {
			limits, err := b.store().Limits(b.Context(), docs, channel)
			b.must(err)
			if len(limits) != 1 || limits[0].Tool != "search_docs" || *limits[0].Most != most || limits[0].Calls != 9 {
				b.Errorf("the limits of %q: %+v", channel, limits)
			}
		}
		if _, err := b.store().CountCall(b.Context(), docs, alerts, "search_docs"); err != nil {
			b.Errorf("the tenth call: %v", err)
		}
		_, err := b.store().CountCall(b.Context(), docs, alerts, "search_docs")
		if reached, ok := errors.AsType[*settings.LimitReached](err); !ok || !reached.Channel {
			b.Errorf("the eleventh call: %v", fmt.Sprint(err))
		}
	})
}
