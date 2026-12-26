package cloudflare_test

import (
	"fmt"
	"strings"
	"testing"

	"lumi/internal/spec"
)

func zonesBy(filter string) string {
	return "query Traffic($id: string, $f: ZoneFilter, $own: ZoneFilter = " + literal(shop) + ") { viewer { zones(filter: " + filter + ", limit: 1) { httpRequestsAdaptiveGroups(limit: 1, filter: {datetime_geq: \"2026-12-01T00:00:00Z\"}) { count } } } }"
}

func literal(id string) string { return fmt.Sprintf("{zoneTag: %q}", id) }

func TestOnlyTheConnectionsZonesAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-6")
	const no = "one of the zones this channel exposes"
	f := newFake()
	f.graphql = `{"data":{}}`
	for name, given := range map[string]map[string]any{
		"named":      {"zones": "shop.example.com"},
		"by account": {"accountId": account},
	} {
		t.Run(name, func(t *testing.T) {
			d := connect(t, f, given)
			d.refused(d.get("/zones/"+foreign), no)
			d.refused(d.get("/zones/"+foreign+"/dns_records"), no)
			if got := d.get("/zones/" + shop + "/settings"); got.Error {
				t.Errorf("its own zone: %+v", got)
			}
			f.take()
			for _, filter := range []string{
				literal(foreign),
				"{zoneTag_in: [\"" + shop + "\", \"" + foreign + "\"]}",
				"{zoneTag: \"\\u0064" + foreign[1:] + "\"}",
				`{zoneTag: """` + foreign + `"""}`,
			} {
				d.refused(d.query(zonesBy(filter), nil), no)
			}
			d.refused(d.query(zonesBy("{zoneTag: $id}"), map[string]any{"id": foreign}), no)
			d.refused(d.query(zonesBy("{zoneTag_in: $id}"), map[string]any{"id": []string{shop, foreign}}), no)
			d.refused(d.query(zonesBy("$f"), map[string]any{"f": map[string]any{"zoneTag": foreign}}), no)
			for filter, why := range map[string]string{
				"{zoneTag_neq: \"x\"}": "the filter may only name zoneTag or zoneTag_in",
				"{OR: [" + literal(shop) + ", {zoneTag_neq: \"" + shop + "\"}]}": "the filter may only name zoneTag or zoneTag_in",
				"{}":                              "a filter by zoneTag is missing",
				"{zoneTag_in: []}":                "a filter by zoneTag is missing",
				"{zoneTag: $missing}":             "zoneTag must be a string",
				"{zoneTag: [[\"" + shop + "\"]]}": "zoneTag must be a string",
			} {
				d.refused(d.query(zonesBy(filter), nil), why)
			}
			d.refused(d.query(zonesBy("$f"), map[string]any{"f": map[string]any{"zoneTag": shop, "zoneTag_gt": "0"}}), "the filter may only name")
			d.refused(d.query("query ($f: F = "+literal(foreign)+") { viewer { zones(filter: $f) { zoneTag } } }", nil), no)
			d.refused(d.query("query ($z: [string!]! = [\""+foreign+"\"]) { viewer { zones(filter: {zoneTag_in: $z}) { zoneTag } } }", nil), no)
			d.refused(d.query("query ($a: F = {x: $a}) { viewer { zones(filter: $a) { zoneTag } } }", nil), `query is not valid GraphQL (unexpected "$")`)
			d.refused(d.query("{ viewer { zones { zoneTag } } }", nil), "a filter by zoneTag is missing")
			d.refused(d.query("{ viewer { ...Mine } } fragment Mine on viewer { shop: zones(filter: "+literal(foreign)+") { zoneTag } }", nil), no)
			d.refused(d.query("{ viewer { ... on viewer @include(if: true) { accounts: zones(limit: 1) { zoneTag } } } }", nil), "a filter by zoneTag is missing")
			for _, fine := range []struct {
				filter    string
				variables map[string]any
			}{{literal(shop), nil}, {"$own", nil}, {"{zoneTag: $id}", map[string]any{"id": shop}}, {"{zoneTag_in: [$id]}", map[string]any{"id": shop}}, {"$f", map[string]any{"f": map[string]any{"zoneTag_in": []string{shop}}}}} {
				if got := d.query(zonesBy(fine.filter), fine.variables); got.Error || len(f.take()) != 1 {
					t.Errorf("%s: %+v", fine.filter, got)
				}
			}
			got := d.get("/zones")
			if got.Error || !strings.Contains(got.Text, shop) || strings.Contains(got.Text, foreign) || strings.Contains(got.Text, blog) != (name == "by account") {
				t.Errorf("the list of zones: %s", got.Text)
			}
			got = d.ask("cloudflare_get", map[string]any{"path": "/zones", "query": map[string]any{"account.id": other}})
			if got.Error || strings.Contains(got.Text, foreign) {
				t.Errorf("the zones of another account: %s", got.Text)
			}
			f.take()
		})
	}
}

func TestAccountDataNeedsTheAccount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-7")
	const none = "this channel exposes zone-level Cloudflare data only (no account is configured)"
	f := newFake()
	f.graphql = `{"data":{}}`
	accounts := func(filter string) string { return "{ viewer { accounts" + filter + " { x { count } } } }" }
	d := connect(t, f, nil)
	d.refused(d.get("/accounts/"+account), none)
	d.refused(d.query(accounts(`(filter: {accountTag: "`+account+`"})`), nil), none)
	d = connect(t, f, map[string]any{"accountId": account})
	d.refused(d.get("/accounts"), "listing accounts is not allowed")
	d.refused(d.get("/accounts/"+other+"/members"), "account ID is not the account this channel exposes")
	d.refused(d.query(accounts(`(filter: {accountTag: "`+other+`"})`), nil), "accountTag is not the account this channel exposes")
	d.refused(d.query(accounts(`(filter: {accountTag_in: $a})`), map[string]any{"a": []string{account, other}}), "accountTag is not the account this channel exposes")
	d.refused(d.query(accounts(""), nil), "a filter by accountTag is missing")
	inside := func(filter string) string {
		return `query ($f: F = {OR: [` + literal(foreign) + `]}) { viewer { accounts(filter: {accountTag: "` + account + `"}) { requests(filter: ` + filter + `) { count } } } }`
	}
	for _, filter := range []string{literal(foreign), "{AND: [{datetime_geq: \"x\"}, {zoneTag_in: [\"" + shop + "\", \"" + foreign + "\"]}]}", "$f"} {
		d.refused(d.query(inside(filter), nil), "zoneTag is not one of the zones this channel exposes")
	}
	d.refused(d.query(inside("$f"), map[string]any{"f": map[string]any{"accountTag": other}}), "accountTag is not the account this channel exposes")
	if got := d.query(inside(literal(shop)), nil); got.Error {
		t.Errorf("one of its zones: %+v", got)
	}
	if got := d.query(accounts(`(filter: {accountTag: "`+account+`"})`), nil); got.Error {
		t.Errorf("its own account: %+v", got)
	}
	if got := d.get("/accounts/" + account + "/rulesets"); got.Error {
		t.Errorf("its own account: %+v", got)
	}
}

func TestOnlyOneQueryIsSent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-8")
	f := newFake()
	f.graphql = `{"data":{}}`
	d := connect(t, f, nil)
	for text, why := range map[string]string{
		"mutation { purge }":   "only read queries are allowed (mutation refused); Cloudflare access is read-only",
		"subscription S { x }": "only read queries are allowed (subscription refused); Cloudflare access is read-only",
		"# query\nmutation M($a: [Int!]! = [1]) { purge(a: $a) }": "(mutation refused)",
		"{ a } mutation { purge }":                                "query must contain exactly one operation",
		"query A { a } query B { b }":                             "query must contain exactly one operation",
		"fragment F on viewer { a }":                              "query must contain exactly one operation",
		"{ a(x: \"}\") ":                                          "query is not valid GraphQL (an early end)",
		"{ a(x: \"open) }":                                        "query is not valid GraphQL (unexpected",
		"{ a } }":                                                 `query is not valid GraphQL (unexpected "}")`,
		"purge { a }":                                             `query is not valid GraphQL (unexpected "purge")`,
		"{ a(x: 1, x: 2) }":                                       `query is not valid GraphQL (unexpected "x")`,
		"query ($a: Int { a }":                                    "query is not valid GraphQL (unexpected \"{\")",
		"{ a(x: [1, {y: ) }":                                      `query is not valid GraphQL (unexpected ")")`,
		"   ":                                                     "query must contain exactly one operation",
	} {
		d.refused(d.query(text, nil), why)
	}
	for _, text := range []string{
		"{ __schema { queryType { name } } }",
		"\ufeffquery Named($a: [Int!] = [1, 2], $b: string = \"mutation { x }\") @live { a: b(x: $a, y: {z: [\"mutation\", ENUM, -1.5e3, null]}) @skip(if: false) { ...F ... on T { c } ... @include(if: true) { d } } } fragment F on T @x { e }",
		"# mutation { purge }\n{ a(x: \"\"\"mutation { \\\"\"\" } \"\"\", y: \"\\\" } mutation {\") }",
	} {
		if got := d.query(text, nil); got.Error || len(f.take()) != 1 {
			t.Errorf("%s: %+v", text, got)
		}
	}
}

func TestResourcesWithCredentialsAreRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-9")
	d := connect(t, newFake(), map[string]any{"accountId": account})
	const why = "the bot does not read Logpush jobs and tunnel tokens, because they carry credentials"
	for _, path := range []string{"/zones/" + shop + "/logpush/jobs", "/accounts/" + account + "/logpush/jobs/1", "/accounts/" + account + "/logpush", "/accounts/" + account + "/cfd_tunnel/1/token"} {
		d.refused(d.get(path), why)
	}
	if got := d.get("/accounts/" + account + "/tokens"); got.Error {
		t.Errorf("the names of tokens: %+v", got)
	}
}

func TestCloudflaresReasonReachesTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-11")
	f := newFake()
	d := connect(t, f, nil)
	f.graphql = `{"data":null,"errors":[{"message":"unknown field \"counts\"","path":["viewer","zones",0],"extensions":{"timestamp":"2026-12-01T00:00:00Z"}},{"message":"two"},{"message":"three"},{"message":"four"}]}`
	if got := d.query("{ viewer { counts } }", nil); got.Text != "Cloudflare rejected the query.\nunknown field \"counts\" (at viewer.zones.0)\ntwo\nthree" || !got.Error {
		t.Errorf("got %+v", got)
	}
	f.graphql = `{"data":null,"errors":[{"message":"` + strings.Repeat("x", 301) + `"}]}`
	if got := d.query("{ a }", nil); got.Text != "Cloudflare rejected the query.\n"+strings.Repeat("x", 299)+"…" {
		t.Errorf("a long reason: %+v", got)
	}
	f.set(func(f *fake) { f.refusal, f.says = 403, "zone analytics are not in the scope of the token" })
	for _, got := range []string{d.query("{ a }", nil).Text, d.get("/user/tokens/verify").Text} {
		if got != "Cloudflare does not allow this to the account of this connection (403). It says: zone analytics are not in the scope of the token" {
			t.Errorf("got %s", got)
		}
	}
}

func TestAFailureWithTheStatusOfASuccess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-14")
	f := newFake()
	d := connect(t, f, nil)
	f.set(func(f *fake) { f.refusal, f.says = 200, "Internal authentication error" })
	const want = "Cloudflare reports a failure: Internal authentication error"
	if got := d.get("/zones/" + shop + "/dns_records"); got.Text != want || !got.Error {
		t.Errorf("got %+v", got)
	}
	if err := d.Box.Check(t.Context(), d.Connection); err == nil || !strings.HasSuffix(err.Error(), want) {
		t.Errorf("the check says %v", err)
	}
	f.set(func(f *fake) { f.refusal = 0 })
	if got := d.get("/zones/" + shop); got.Error || d.Check().Problem != "" {
		t.Errorf("afterwards its zones are gone: %+v", got)
	}
}

func TestARequestIsBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CFL-12")
	f := newFake()
	f.graphql = `{"data":{}}`
	d := connect(t, f, nil)
	long := func(n int) string { return "{ a #" + strings.Repeat("x", n-7) + "\n}" }
	if got := d.query(long(16_384), nil); got.Error || len(f.take()) != 1 {
		t.Errorf("the longest query: %+v", got)
	}
	d.refused(d.query(long(16_385), nil), "input.query must have between 1 and 16384 characters")
	d.refused(d.query("{ a #"+strings.Repeat("é", 8_192)+"\n}", nil), "The query may have 16384 bytes and its variables 8192.")
	d.refused(d.query("{ a }", map[string]any{"x": strings.Repeat("x", 8_185)}), "The query may have 16384 bytes and its variables 8192.")
	d.refused(d.get("/zones/"+shop+"/"+strings.Repeat("x", 473)), "input.path must have between 1 and 512 characters")
	parameters := map[string]any{}
	for i := range 17 {
		parameters[fmt.Sprintf("p%d", i)] = i
	}
	d.refused(d.ask("cloudflare_get", map[string]any{"path": "/zones/" + shop, "query": parameters}), "query takes at most 16 parameters")
	for name, c := range map[string]struct {
		value any
		why   string
	}{
		"per_page": {0, "per_page must be a positive integer"},
		"a b":      {"x", `query parameter name "a b" is invalid`},
		"list":     {[]int{1}, "query parameter list must be a string, number or boolean"},
		"text":     {strings.Repeat("x", 513), "query parameter text is too long"},
	} {
		d.refused(d.ask("cloudflare_get", map[string]any{"path": "/zones/" + shop, "query": map[string]any{name: c.value}}), c.why)
	}
	for _, path := range []string{"/zones/" + shop + "/../" + foreign, "/zones/" + shop + "/x?y=1", "/zones/" + shop + "/%2e%2e", "/user", "/zones/" + shop + "//x", "zones", "/zones/" + strings.ToUpper(shop), "/zones/" + shop + "/x#y"} {
		d.refused(d.get(path), "path must be /zones, /zones/{zone_id}[/...]")
	}
	f.graphql = `{"data":"` + strings.Repeat("x", 2_000_000) + `"}`
	if got := d.query("{ a }", nil); got.Text != "the answer of Cloudflare is larger than 2 MB; ask for less" || !got.Error {
		t.Errorf("a large answer: %.200s", got.Text)
	}
}
