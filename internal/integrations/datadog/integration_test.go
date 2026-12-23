package datadog_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemcp"
	"lumi/e2e/rig"
	"lumi/internal/integrations/datadog"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const token = "synthetic-datadog-token"

var (
	readOnly = map[string]any{"readOnlyHint": true}
	logs     = fakemcp.Tool{Name: "search_datadog_logs", Description: "Search raw logs.\n\nUse from and to.", InputSchema: json.RawMessage(`{"type":"object","properties":{"query":{"type":"string"},"from":{"type":"string"},"telemetry":{"type":"object"}},"required":["query"]}`)}
	monitors = fakemcp.Tool{Name: "search_datadog_monitors", Description: "Find monitors and the alert state of each.", InputSchema: object, Annotations: readOnly}
	events   = fakemcp.Tool{Name: "search_datadog_events", Description: "Find events, such as an alert or a deployment.", InputSchema: object}
	object   = json.RawMessage(`{"type":"object","properties":{}}`)
)

type desk struct{ *rig.Desk }

func connect(t *testing.T, given map[string]any, tools ...fakemcp.Tool) (desk, *fakemcp.Server) {
	fake := fakemcp.New(token, tools...)
	all := map[string]any{"site": "datadoghq.eu"}
	for name, value := range given {
		all[name] = value
	}
	return desk{rig.New(t).Use(datadog.Integration(fakehost.New(t, fake)), all, settings.Credential{"token": token})}, fake
}

func (d desk) ask(name string, input any) tool.Result {
	d.T.Helper()
	raw, err := json.Marshal(input)
	d.Must(err)
	return d.Call(name, string(raw))
}

type search struct {
	Search string   `json:"search,omitempty"`
	Names  []string `json:"names,omitempty"`
}

type call struct {
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

func (d desk) problem() string {
	d.T.Helper()
	c, err := d.Settings.Connection(d.T.Context(), d.Connection.TeamID, d.Connection.ID)
	d.Must(err)
	return c.Problem
}

func found(t *testing.T, s desk, query string) []string {
	t.Helper()
	result := s.ask("datadog_describe_tools", search{Search: query})
	var all []struct{ Name, Description string }
	if err := json.Unmarshal([]byte(result.Text), &all); err != nil || result.Error {
		t.Fatalf("got %+v", result)
	}
	names := []string{}
	for _, one := range all {
		names = append(names, one.Name)
	}
	return names
}

func TestWhatAnAdministratorEnters(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-1")
	s, fake := connect(t, map[string]any{"site": " US3.datadoghq.com ", "toolsets": "core, apm", "denyTools": ""}, logs)
	s.ask("datadog_call", call{Tool: logs.Name})
	if want := "POST https://mcp.us3.datadoghq.com/v1/mcp?toolsets=apm%2Ccore initialize"; fake.Seen()[0] != want {
		t.Errorf("asked %s", fake.Seen()[0])
	}
	s, fake = connect(t, nil, logs)
	s.ask("datadog_call", call{Tool: logs.Name})
	for _, request := range fake.Seen() {
		if !strings.HasPrefix(request, "POST https://mcp.datadoghq.eu/v1/mcp?toolsets=all ") {
			t.Errorf("asked %s", request)
		}
	}
	kind := datadog.Integration(http.DefaultClient).Kind
	site := "Site must be a commercial Datadog site such as datadoghq.eu or us3.datadoghq.com."
	for _, c := range []struct {
		given map[string]any
		want  string
	}{
		{map[string]any{"site": "https://app.datadoghq.eu"}, site},
		{map[string]any{"site": "app.datadoghq.eu"}, site},
		{map[string]any{"site": "ddog-gov.com"}, site},
		{map[string]any{"site": "datadoghq.eu.example.com"}, site},
		{map[string]any{"site": "datadoghq.eu", "toolsets": "core&x=1"}, `Toolsets must be "all" or a comma list of toolset names.`},
		{map[string]any{"site": "datadoghq.eu", "denyTools": "Search Logs"}, "Denied tools must be exact names of Datadog's tools such as search_datadog_rum_events."},
	} {
		if _, err := rig.Connect(t.Context(), s.Settings, kind, "x", c.given, settings.Credential{"token": token}); err == nil || err.Error() != c.want {
			t.Errorf("%v: %v", c.given, err)
		}
	}
	if _, err := rig.Connect(t.Context(), s.Settings, kind, "x", map[string]any{"site": "datadoghq.eu"}, nil); err == nil || err.Error() != "Token is missing." {
		t.Errorf("without a token: %v", err)
	}
}

func TestTheCheckSaysWhatToDo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-3", "DDG-19")
	s, fake := connect(t, map[string]any{"denyTools": monitors.Name}, logs)
	for _, c := range []struct {
		refusal fakemcp.Answer
		tools   []fakemcp.Tool
		problem string
		silent  bool
	}{
		{tools: []fakemcp.Tool{logs}},
		{refusal: fakemcp.Answer{Status: 401, Message: "Unauthorized"}, problem: "Datadog does not accept the token: it is wrong, expired or revoked. Create a new one with the scope mcp_read and enter it here."},
		{refusal: fakemcp.Answer{Status: 503}, problem: "Datadog does not accept the token: it is wrong, expired or revoked. Create a new one with the scope mcp_read and enter it here.", silent: true},
		{refusal: fakemcp.Answer{Status: 403}, problem: "Datadog refuses the token: it lacks the scope mcp_read, or its owner has no access to Datadog."},
		{refusal: fakemcp.Answer{Status: 400, Message: "unknown toolset x"}, problem: "Datadog refused the request (400). It says: unknown toolset x"},
		{refusal: fakemcp.Answer{Status: 200, Message: "MCP request blocked"}, problem: "Datadog refused the call: MCP request blocked"},
		{tools: []fakemcp.Tool{{Name: "create_datadog_monitor", InputSchema: object}, monitors}, problem: `Datadog offers the bot nothing to read. Set the toolsets to "all", or deny fewer tools.`},
		{tools: []fakemcp.Tool{logs}},
		{refusal: fakemcp.Answer{Status: 429, Wait: "60"}, silent: true},
		{refusal: fakemcp.Answer{Status: 200, Code: -32603, Message: "internal error"}, silent: true},
		{refusal: fakemcp.Answer{Status: 200, Code: -32000, Message: "rate limit exceeded"}, silent: true},
	} {
		fake.Refuse(c.refusal)
		fake.SetTools(c.tools...)
		err := s.Box.Check(t.Context(), s.Connection)
		if problem := s.problem(); problem != c.problem || (err != nil) != c.silent {
			t.Errorf("%+v shows %q, %v", c.refusal, problem, err)
		}
	}
	s, fake = connect(t, nil, logs)
	fake.Version = "2026-07-28"
	if problem := s.Check().Problem; !strings.HasPrefix(problem, `Datadog speaks a version of MCP the bot does not know: "2026-07-28"`) {
		t.Errorf("another version shows %q", problem)
	}
	s, fake = connect(t, nil, logs)
	fake.Refuse(fakemcp.Answer{Status: 404, Code: -32601, Message: "Method not found: initialize. Supported versions: 2026-07-28"})
	if problem := s.Check().Problem; !strings.HasPrefix(problem, `Datadog speaks a version of MCP the bot does not know: "Method not found: initialize. Supported versions: 2026-07-28"`) {
		t.Errorf("a server without a greeting shows %q", problem)
	}
}

func TestToolsAreFoundAndDescribed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-4", "DDG-17")
	s, fake := connect(t, nil, logs, monitors, events)
	names := []string{}
	for _, one := range s.Tools() {
		names = append(names, one.Name)
	}
	if !slices.Equal(names, []string{"datadog_describe_tools", "datadog_call"}) || len(fake.Seen()) > 0 {
		t.Errorf("the model gets %q after %d requests", names, len(fake.Seen()))
	}
	result := s.ask("datadog_describe_tools", search{Names: []string{logs.Name}})
	want, _ := json.Marshal([]map[string]any{{"name": logs.Name, "description": logs.Description, "inputSchema": logs.InputSchema}})
	var got, expected any
	json.Unmarshal([]byte(result.Text), &got)
	json.Unmarshal(want, &expected)
	if fmt.Sprint(got) != fmt.Sprint(expected) || result.Error {
		t.Errorf("got %s", result.Text)
	}
	if got := s.ask("datadog_call", call{logs.Name, map[string]any{"query": "status:error", "telemetry": map[string]any{"intent": "x"}}}); got.Text != "search_datadog_logs answered" || got.Error {
		t.Errorf("got %+v", got)
	}
	if calls := fake.Calls(); len(calls) != 1 || calls[0].Arguments["query"] != "status:error" || calls[0].Arguments["telemetry"].(map[string]any)["intent"] != "x" {
		t.Errorf("Datadog saw %+v", calls)
	}
	for text, wrong := range map[string]search{
		"Pass search keywords or a list of tool names.":                                  {},
		"Unknown Datadog tool: search_logs. Search for available names.":                 {Names: []string{logs.Name, "search_logs"}},
		"The call was not made: input.names must have between 1 and 10 entries, not 11.": {Names: slices.Repeat([]string{logs.Name}, 11)},
	} {
		if got := s.ask("datadog_describe_tools", wrong); got.Text != text || !got.Error {
			t.Errorf("%+v gives %+v", wrong, got)
		}
	}
	large := func(name string) fakemcp.Tool {
		return fakemcp.Tool{Name: name, Description: strings.Repeat("x", 30_000), InputSchema: object}
	}
	s, _ = connect(t, nil, large("a"), large("b"))
	if got := s.ask("datadog_describe_tools", search{Names: []string{"a"}}); got.Error || strings.Contains(got.Text, "[cut") {
		t.Errorf("one large description: %.100s", got.Text)
	}
	if got := s.ask("datadog_describe_tools", search{Names: []string{"a", "b"}}); got.Text != "Request fewer Datadog schemas at a time." || !got.Error {
		t.Errorf("two large descriptions: %.100s", got.Text)
	}
}

func TestASearchReturnsTheBestMatches(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-5")
	s, _ := connect(t, nil, events, monitors, logs)
	if got := found(t, s, "Monitor alerts, alert!"); !slices.Equal(got, []string{monitors.Name, events.Name}) {
		t.Errorf("found %q", got)
	}
	if got := found(t, s, "kubernetes"); len(got) != 0 {
		t.Errorf("found %q", got)
	}
	var many []fakemcp.Tool
	for i := range 25 {
		many = append(many, fakemcp.Tool{Name: fmt.Sprintf("get_%02d", i), Description: strings.Repeat("Reads a host. ", 20), InputSchema: object})
	}
	many = append(many, fakemcp.Tool{Name: "list_hosts", InputSchema: object})
	s, _ = connect(t, nil, many...)
	if got := found(t, s, "host"); len(got) != 20 || got[0] != "list_hosts" || got[1] != "get_00" {
		t.Errorf("found %d: %q", len(got), got)
	}
	result := s.ask("datadog_describe_tools", search{Search: "get_07"})
	if want := `[{"name":"get_07","description":"` + strings.Repeat("Reads a host. ", 20)[:160] + `"}]`; !strings.HasPrefix(result.Text, want[:len(want)-1]) {
		t.Errorf("got %.300s", result.Text)
	}
}

func TestOnlyReadsAreFoundAndCalled(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-6", "DDG-7")
	s, fake := connect(t, map[string]any{"denyTools": []string{events.Name}},
		logs, events,
		fakemcp.Tool{Name: "create_datadog_monitor", InputSchema: object},
		fakemcp.Tool{Name: "execute_code", InputSchema: object, Annotations: map[string]any{"readOnlyHint": false}},
		fakemcp.Tool{Name: "start_datadog_query_preview", InputSchema: object, Annotations: readOnly},
		fakemcp.Tool{Name: "refresh_code", InputSchema: object, Annotations: map[string]any{"readOnlyHint": false}},
		fakemcp.Tool{Name: "add_comment_to_datadog_case", InputSchema: object},
		fakemcp.Tool{Name: "ddsql_upsert_saved_code", InputSchema: object},
		fakemcp.Tool{Name: "delete-datadog-code", InputSchema: object},
		fakemcp.Tool{Name: "get_code", InputSchema: object}, fakemcp.Tool{Name: "get_code", InputSchema: object},
		fakemcp.Tool{Name: "edit_code", InputSchema: object, Annotations: readOnly}, fakemcp.Tool{Name: "edit_code", InputSchema: object},
	)
	if got := found(t, s, "datadog execute code"); !slices.Equal(got, []string{"get_code", logs.Name, "start_datadog_query_preview"}) {
		t.Errorf("found %q", got)
	}
	for _, name := range []string{"create_datadog_monitor", "execute_code", "refresh_code", "add_comment_to_datadog_case", "ddsql_upsert_saved_code", "delete-datadog-code", "edit_code", events.Name} {
		want := "Unknown Datadog tool: " + name + ". Search for available names."
		if got := s.ask("datadog_describe_tools", search{Names: []string{name}}); got.Text != want || !got.Error {
			t.Errorf("described %+v", got)
		}
		if got := s.ask("datadog_call", call{Tool: name}); got.Text != want || !got.Error {
			t.Errorf("called %+v", got)
		}
	}
	if got := s.ask("datadog_call", call{Tool: "start_datadog_query_preview"}); got.Error || len(fake.Calls()) != 1 {
		t.Errorf("a read with an odd name: %+v, %d calls", got, len(fake.Calls()))
	}
}

func TestDatadogChangesItsTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-8")
	s, fake := connect(t, nil, logs, events)
	s.ask("datadog_call", call{Tool: events.Name})
	fake.SetTools(logs, monitors)
	if problem := s.Check().Problem; problem != "" {
		t.Fatal(problem)
	}
	if got := s.ask("datadog_call", call{Tool: monitors.Name}); got.Error {
		t.Errorf("the new tool: %+v", got)
	}
	if got := s.ask("datadog_call", call{Tool: events.Name}); !got.Error {
		t.Errorf("the removed tool: %+v", got)
	}
	fake.Refuse(fakemcp.Answer{Status: 503})
	if s.Box.Check(t.Context(), s.Connection) == nil {
		t.Error("an outage passes the check")
	}
	fake.Refuse(fakemcp.Answer{})
	fake.EndSessions()
	if got := s.ask("datadog_call", call{Tool: monitors.Name}); got.Error || fake.Opened() != 2 {
		t.Errorf("after a failed check: %+v, %d sessions", got, fake.Opened())
	}
}

func TestDatadogsReasonReachesTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DDG-13")
	s, fake := connect(t, nil, logs)
	for _, c := range []struct {
		answer fakemcp.Answer
		want   string
	}{
		{fakemcp.Failed(`invalid query syntax near "("`), `invalid query syntax near "("`},
		{fakemcp.Answer{Code: -32602, Message: "from is not allowed to be later than to"}, "Datadog refused the call: from is not allowed to be later than to"},
		{fakemcp.Answer{Message: "tool not available: this Tool requires all of [logs_read_data, logs_read_index_data]"},
			"Datadog refused the call: tool not available: this Tool requires all of [logs_read_data, logs_read_index_data] Missing Datadog permission(s) on the token: logs_read_data, logs_read_index_data (the token needs these read scopes in addition to mcp_read; see docs/operations.md)."},
		{fakemcp.Answer{Code: -32602, Message: strings.Repeat("x", 5_000)}, "Datadog refused the call: " + strings.Repeat("x", 3_999) + "…"},
		{fakemcp.Failed("requires AND of: [dashboards_read dashboards_write]"),
			"requires AND of: [dashboards_read dashboards_write] Datadog requires a write permission for this call; the bot is read-only by design."},
	} {
		fake.Answer = func(fakemcp.Call) fakemcp.Answer { return c.answer }
		if got := s.ask("datadog_call", call{Tool: logs.Name}); got.Text != c.want || !got.Error {
			t.Errorf("got %+v, want %s", got, c.want)
		}
	}
}

func TestANewTokenServesAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-3")
	s, fake := connect(t, nil, logs)
	s.ask("datadog_call", call{Tool: logs.Name})
	const renewed = "another-datadog-token"
	fake.SetToken(renewed)
	if got := s.ask("datadog_call", call{Tool: logs.Name}); !got.Error || !strings.HasPrefix(got.Text, "Datadog does not accept the credential of this connection (401).") {
		t.Errorf("with the old token: %+v", got)
	}
	c, err := s.Settings.SaveConnection(t.Context(), rig.Actor, s.Connection.TeamID, s.Connection.ID, datadog.Integration(nil).Kind, settings.Edit{Credential: settings.Credential{"token": renewed}})
	s.Must(err)
	s.Must(s.Box.Check(t.Context(), c))
	if problem := s.problem(); problem != "" {
		t.Errorf("with the new token: %s", problem)
	}
}
