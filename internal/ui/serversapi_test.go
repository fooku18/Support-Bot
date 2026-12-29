package ui

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func number(value any) string { return fmt.Sprintf("%.0f", value) }

func TestMCPServersByScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-37", "MCP-11")
	s := open(t)
	c := s.script()
	safe := map[string]any{"readOnlyHint": true}
	s.Server.SetTools(offering("read_page", safe, object), offering("find_page", safe, object), offering("execute_sql", safe, object))
	added := c.must("POST", api+"/mcp-servers", `{"slug":"docs","label":"Docs","endpoint":"https://mcp.example.com/mcp","token":"synthetic-bearer-token","giveToNewChannels":true}`)
	id := at(added, "server", "id").(string)
	path := api + "/mcp-servers/" + id
	view := c.must("GET", path, "")
	same(t, "the new server", []any{at(view, "server", "slug"), at(view, "server", "mode"), at(view, "server", "allowed"), at(view, "server", "giveToNewChannels"), at(view, "server", "membersCanAssign"), at(view, "auth"), at(view, "status", "ready"), at(view, "channels")},
		`["docs", "custom", [], true, false, {"kind": "bearer"}, true, []]`)
	hashes := map[string]string{}
	for _, one := range at(view, "status", "inventory").([]any) {
		hashes[at(one, "name").(string)] = at(one, "schemaHash").(string)
	}
	if len(hashes) != 3 {
		t.Fatalf("the inventory is %v", at(view, "status", "inventory"))
	}
	revision := number(at(view, "server", "configRevision"))
	change := func(fields string) (int, map[string]any) {
		return c.call("PATCH", path, `{"expectedConfigRevision":`+revision+`,`+fields+`}`)
	}
	made := func(fields string) map[string]any {
		t.Helper()
		status, out := change(fields)
		if status != http.StatusOK {
			t.Fatalf("%s answers %d: %v", fields, status, out)
		}
		revision = number(at(out, "server", "configRevision"))
		return out["server"].(map[string]any)
	}
	allow := func(tool, hash string) string {
		raw, _ := json.Marshal(map[string]string{"name": tool, "schemaHash": hash})
		return `"mode":"custom","allowed":[` + string(raw) + `]`
	}

	for _, body := range []string{`{` + allow("read_page", hashes["read_page"]) + `}`, `{"expectedConfigRevision":1,` + allow("read_page", hashes["read_page"]) + `}`} {
		if status, out := c.call("PATCH", path, body); status != http.StatusConflict || !strings.Contains(at(out, "error").(string), "expectedConfigRevision") {
			t.Errorf("%s answers %d: %v", body, status, out)
		}
	}
	stale := revision
	now := made(`"expectedEndpointRevision":` + number(at(view, "server", "endpointRevision")) + `,` + allow("read_page", hashes["read_page"]))
	same(t, "the permissions", []any{now["mode"], now["allowed"]}, `["custom", [{"name": "read_page", "schemaHash": "`+hashes["read_page"]+`"}]]`)
	if status, _ := c.call("PATCH", path, `{"expectedConfigRevision":`+stale+`,"mode":"auto"}`); status != http.StatusConflict {
		t.Errorf("a change made on what was there before answers %d", status)
	}
	made(`"whenToUse":{"read_page":"Reads one page.","find_page":"Finds pages."},"giveToNewChannels":false`)
	now = made(`"label":"Handbook","whenToUse":{"read_page":"Reads a page."}`)
	same(t, "the texts", []any{now["whenToUse"], now["giveToNewChannels"], now["label"]}, `[{"read_page": "Reads a page."}, false, "Handbook"]`)
	unchanged := revision
	for _, on := range []string{"true", "false"} {
		now = made(`"membersCanAssign":` + on)
		same(t, "the switch for members, and the permissions", []any{now["membersCanAssign"], now["mode"], now["allowed"]}, `[`+on+`, "custom", [{"name": "read_page", "schemaHash": "`+hashes["read_page"]+`"}]]`)
	}
	if revision != unchanged {
		t.Errorf("the switch for members changes the revision %s to %s", unchanged, revision)
	}
	now = made(`"mode":"auto","denied":["find_page"]`)
	same(t, "Auto", []any{now["mode"], now["allowed"], now["denied"]}, `["auto", [], ["find_page"]]`)

	for fields, want := range map[string]int{
		allow("read_page", "other"): http.StatusConflict,
		allow("made_up", "other"):   http.StatusBadRequest,
		`"allowed":[]`:              http.StatusBadRequest,
		`"mode":"auto","allowed":[{"name":"read_page","schemaHash":"x"}]`: http.StatusBadRequest,
		`"mode":"custom","denied":["read_page"]`:                          http.StatusBadRequest,
		`"mode":"auto","denied":["execute_sql"]`:                          http.StatusBadRequest,
		`"label":"Half","whenToUse":{"made_up":"Nothing."}`:               http.StatusBadRequest,
		`"endpoint":"https://other.example.com/mcp"`:                      http.StatusBadRequest,
		`"tokenUrl":"https://mcp.example.com/token"`:                      http.StatusBadRequest,
		`"expectedEndpointRevision":1,"label":"Half"`:                     http.StatusConflict,
		`"grantGeneration":1`:                                             http.StatusBadRequest,
	} {
		if status, out := change(fields); status != want {
			t.Errorf("%s answers %d, not %d: %v", fields, status, want, out)
		}
	}
	if label := at(c.must("GET", path, ""), "server", "label"); label != "Handbook" {
		t.Errorf("a change that was refused in part left the label %q", label)
	}
	raw, _ := json.Marshal([]any{c.must("GET", path, ""), c.must("GET", api+"/mcp-servers", ""), c.must("GET", api+"/tools", "")})
	if strings.Contains(string(raw), "synthetic-bearer-token") {
		t.Errorf("the API shows the token: %s", raw)
	}

	servers := api + "/channels/" + rig.Channel + "/mcp-servers"
	before := c.must("GET", servers, "")
	same(t, "the servers of the channel", before["serverIds"], `[]`)
	if status, _ := c.call("PUT", servers, `{"serverIds":["`+id+`"]}`); status != http.StatusConflict {
		t.Errorf("servers without a fingerprint answer %d", status)
	}
	put := `{"serverIds":["` + id + `"],"fingerprint":"` + before["fingerprint"].(string) + `"}`
	same(t, "the servers of the channel", c.must("PUT", servers, put)["serverIds"], `["`+id+`"]`)
	if status, _ := c.call("PUT", servers, strings.Replace(put, `"`+id+`"`, "", 1)); status != http.StatusConflict {
		t.Errorf("servers with the fingerprint from before answer %d", status)
	}
	if status, _ := c.call("PUT", api+"/channels/"+rig.Channel+"/tools/mcp", `{"instanceId":"`+id+`"}`); status != http.StatusBadRequest {
		t.Errorf("a server as a tool of the channel answers %d", status)
	}

	limit := c.must("PUT", path+"/limits", `{"tool":"read_page","dailyCalls":50}`)
	same(t, "the limits of the workspace", limit["tools"], `[{"tool": "read_page", "dailyCalls": 50, "calls": 0}]`)
	if day, ends := limit["day"], limit["resetsAt"]; day == "" || !strings.HasSuffix(ends.(string), "T00:00:00Z") {
		t.Errorf("the day is %v until %v", day, ends)
	}
	limits := servers + "/" + id + "/limits"
	same(t, "the limits of the channel", c.must("PUT", limits, `{"tool":"read_page","dailyCalls":"0"}`)["tools"], `[{"tool": "read_page", "dailyCalls": 0, "calls": 0}]`)
	for _, none := range []string{`null`, `""`} {
		same(t, "the limits of the channel", c.must("PUT", limits, `{"tool":"read_page","dailyCalls":`+none+`}`)["tools"], `[]`)
	}
	for _, body := range []string{`{"tool":"read_page"}`, `{"tool":"read_page","dailyCalls":-1}`, `{"tool":"read_page","dailyCalls":1000001}`, `{"tool":"made_up","dailyCalls":1}`, `{"tool":"a\u0000","dailyCalls":1}`} {
		if status, out := c.call("PUT", limits, body); status != http.StatusBadRequest {
			t.Errorf("the limit %s answers %d: %v", body, status, out)
		}
	}
	for _, missing := range []string{api + "/mcp-servers/con_0", api + "/mcp-servers/con_0/limits", api + "/channels/C0E2E09999/mcp-servers", api + "/channels/C0E2E09999/mcp-servers/" + id + "/limits"} {
		if status, _ := c.call("GET", missing, ""); status != http.StatusNotFound {
			t.Errorf("%s answers %d", missing, status)
		}
	}

	revision = number(at(c.must("GET", path, ""), "server", "configRevision"))
	last := `{"expectedConfigRevision":` + revision + `}`
	if status, out := c.call("DELETE", path, last); status != http.StatusConflict || !strings.Contains(at(out, "error").(string), "still uses") {
		t.Errorf("deleting a server in use answers %d: %v", status, out)
	}
	c.must("PUT", servers, `{"serverIds":[],"fingerprint":"`+c.must("GET", servers, "")["fingerprint"].(string)+`"}`)
	if status, _ := c.call("DELETE", path, `{}`); status != http.StatusConflict {
		t.Errorf("deleting without a revision answers %d", status)
	}
	c.must("DELETE", path, last)
	same(t, "the servers", c.must("GET", api+"/mcp-servers", "")["servers"], `[]`)
}

func TestClientCredentialsByScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-37", "MCP-1", "MCP-3")
	s := open(t)
	c := s.script()
	server := func(more string) string {
		return `{"slug":"docs","label":"Docs","endpoint":"https://mcp.example.com/mcp"` + more + `}`
	}
	client := `,"tokenUrl":"https://mcp.example.com/token","clientId":"lumi","clientSecret":"synthetic-client-secret"`
	for _, body := range []string{server(""), server(client + `,"authKind":"bearer"`), server(`,"token":"synthetic-bearer-token","authKind":"client_credentials"`), server(client + `,"token":"synthetic-bearer-token"`)} {
		if status, out := c.call("POST", api+"/mcp-servers", body); status != http.StatusBadRequest {
			t.Errorf("%s answers %d: %v", body, status, out)
		}
	}
	added := c.must("POST", api+"/mcp-servers", server(client+`,"authKind":"client_credentials"`))
	path := api + "/mcp-servers/" + at(added, "server", "id").(string)
	view := c.must("GET", path, "")
	same(t, "the way to sign in", view["auth"], `{"kind": "client_credentials", "tokenUrl": "https://mcp.example.com/token", "clientId": "lumi"}`)
	made := `{"expectedConfigRevision":` + number(at(view, "server", "configRevision")) + `,`
	if status, _ := c.call("PATCH", path, made+`"clientId":"other"}`); status != http.StatusBadRequest {
		t.Errorf("another client with the stored secret answers %d", status)
	}
	c.must("PATCH", path, made+`"clientId":"other","clientSecret":"another-client-secret"}`)
	same(t, "the client", at(c.must("GET", path, ""), "auth", "clientId"), `"other"`)
}
