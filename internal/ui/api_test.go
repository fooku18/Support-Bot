package ui

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

type script struct {
	*browser
	token string
}

func (s *site) script() *script {
	s.T.Helper()
	token, err := s.Accounts.NewToken(s.T.Context(), "test", "nightly")
	s.Must(err)
	return &script{s.visitor(), token}
}

func (c *script) call(method, path, body string) (int, map[string]any) {
	c.T.Helper()
	req, err := http.NewRequestWithContext(c.T.Context(), method, c.server.URL+path, strings.NewReader(body))
	c.Must(err)
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	res, err := c.http.Do(req)
	c.Must(err)
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	c.Must(err)
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || res.Header.Get("Content-Type") != "application/json" {
		c.T.Errorf("%s %s answers %d with %s: %.200s", method, path, res.StatusCode, res.Header.Get("Content-Type"), raw)
	}
	return res.StatusCode, out
}

func (c *script) must(method, path, body string) map[string]any {
	c.T.Helper()
	status, out := c.call(method, path, body)
	if status != http.StatusOK && status != http.StatusCreated {
		c.T.Fatalf("%s %s %s answers %d: %v", method, path, body, status, out)
	}
	return out
}

func at(value any, path ...string) any {
	for _, name := range path {
		in, ok := value.(map[string]any)
		if !ok {
			return nil
		}
		value = in[name]
	}
	return value
}

func same(t *testing.T, what string, got any, want string) {
	t.Helper()
	var expected any
	if err := json.Unmarshal([]byte(want), &expected); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, expected) {
		raw, _ := json.Marshal(got)
		t.Errorf("%s is %s, not %s", what, raw, want)
	}
}

const api = "/api/installations/" + team

func TestWhoUsesTheAPI(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-29", "UIX-31")
	s := open(t)
	c := s.script()
	c.must("GET", "/api/installations", "")
	for _, token := range []string{"", "made-up", strings.ToUpper(c.token)} {
		other := &script{s.visitor(), token}
		for _, path := range []string{"/api/installations", "/api/nothing"} {
			if status, out := other.call("GET", path, ""); status != http.StatusUnauthorized || !strings.Contains(at(out, "error").(string), "Authorization: Bearer") {
				t.Errorf("the token %q gets %d %v from %s", token, status, out, path)
			}
		}
	}
	session := &script{s.signedIn(boss), ""}
	if status, _ := session.call("GET", "/api/installations", ""); status != http.StatusUnauthorized {
		t.Errorf("the session of a browser gets %d", status)
	}
	if p := c.send("GET", "/audit", nil, "Authorization", "Bearer "+c.token); p.Status != http.StatusSeeOther {
		t.Errorf("the token opens a page: %d", p.Status)
	}
}

func TestTheAPIHasWhatOperationsSay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-30")
	raw, err := os.ReadFile("../../docs/operations.md")
	if err != nil {
		t.Fatal(err)
	}
	_, section, _ := strings.Cut(string(raw), "\n### API\n")
	section, _, _ = strings.Cut(section, "\n## ")
	quoted := regexp.MustCompile("`([^`]+)`")
	whole := strings.NewReplacer("<team>", "/api/installations/{team}", "<channel>", "/api/installations/{team}/channels/{channel}", "<ID>", "{id}", "<kind>", "{kind}")
	var named []string
	for line := range strings.Lines(section) {
		cells := strings.Split(line, "|")
		if len(cells) < 4 {
			continue
		}
		for _, address := range quoted.FindAllStringSubmatch(cells[1], -1) {
			for _, method := range quoted.FindAllStringSubmatch(cells[2], -1) {
				named = append(named, method[1]+" "+whole.Replace(address[1]))
			}
		}
	}
	there := append(slices.Clone(open(t).UI.calls), costsFile)
	slices.Sort(named)
	slices.Sort(there)
	if !slices.Equal(named, there) {
		t.Errorf("docs/operations.md names\n%s\nthe server has\n%s", strings.Join(named, "\n"), strings.Join(there, "\n"))
	}
}

func TestTheAPIRefusesWhatItDoesNotKnow(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-31")
	s := open(t)
	c := s.script()
	before := s.latest().ID
	for _, one := range []struct {
		method, path, body string
		status             int
		says               string
	}{
		{"GET", "/api/nothing", "", 404, "nothing at this address"},
		{"POST", api + "/channels", "", 404, "nothing at this address"},
		{"GET", "/api/installations/T0E2E09999/channels", "", 404, "does not exist"},
		{"GET", api + "/channels/C0E2E09999/tools", "", 404, "does not exist"},
		{"PATCH", api, `{"teamName":"Other"}`, 400, `unknown field "teamName"`},
		{"PATCH", api, `{"trustedBotSenders":[{"botId":"B0123456789","channelIds":[],"everywhere":true}]}`, 400, `unknown field "everywhere"`},
		{"PATCH", api, `{"trustedBotSenders":[{"botId":"nonsense","allChannels":true}]}`, 400, "is no bot ID"},
		{"PUT", api + "/cross-post", `{}`, 400, "Set crossPost to true or false."},
		{"PUT", api + "/cross-post", `{"crossPost":"yes"}`, 400, "does not fit"},
		{"PUT", api + "/cross-post", `{"crossPost":true} {}`, 400, "something follows"},
		{"PUT", api + "/cross-post", ``, 400, "does not fit"},
		{"PUT", api + "/cross-post", `{"crossPost":true,"note":"` + strings.Repeat("a", 256<<10) + `"}`, 413, "larger than 256 KiB"},
		{"PUT", api + "/model", `{"effort":"high"}`, 400, "Set key"},
		{"PUT", api + "/model", `{"key":"made-up"}`, 400, "made-up"},
		{"PUT", api + "/prompt", `{}`, 400, "Set text"},
		{"PUT", api + "/channels/" + rig.Channel, `{"enabled":null}`, 400, "Set enabled"},
		{"PUT", api + "/channels/C0E2E09999", `{"enabled":true}`, 409, "The assistant is not in this channel"},
		{"PUT", api + "/channels/" + rig.Channel + "/prompt", `{"text":"Mine."}`, 409, "changed in the meantime"},
		{"PUT", api + "/channels/" + rig.Channel + "/replies", `{"fingerprint":"x"}`, 400, "Set autoReplies or newThreads"},
		{"PUT", api + "/channels/" + rig.Channel + "/tools/forge", `{"instanceId":"con_0"}`, 400, "has no forge connection"},
		{"PUT", api + "/channels/" + rig.Channel + "/tools/forge", `{}`, 400, "Set instanceId"},
		{"PUT", api + "/channels/" + rig.Channel + "/tools/forge", `{"instanceId":"con_0\u0000"}`, 400, "Set instanceId"},
		{"POST", api + "/tools", `{"kind":"made-up","label":"x"}`, 400, "kind must be one of forge, board, mcp."},
		{"POST", api + "/tools", `{"kind":"forge","label":"x","settings":{"host":"forge.example.com","port":"1"},"credential":{"token":"synthetic-token"}}`, 400, `no setting "port"`},
		{"POST", api + "/tools", `{"kind":"forge","label":"x","settings":{"host":"forge.example.com"},"credential":{"token":"synthetic\u0000token"}}`, 400, "Token must be a token"},
		{"POST", api + "/tools", `{"kind":"board","label":"x","status":"on"}`, 400, "status must be enabled or disabled."},
		{"DELETE", api + "/tools/con_0", "", 404, "does not exist"},
		{"GET", "/api/audit?limit=1001", "", 400, "limit must be a number from 1 to 1000."},
	} {
		status, out := c.call(one.method, one.path, one.body)
		if says, _ := at(out, "error").(string); status != one.status || !strings.Contains(says, one.says) {
			t.Errorf("%s %s %.80s answers %d %v", one.method, one.path, one.body, status, out)
		}
	}
	if now := s.latest(); now.ID != before {
		t.Errorf("something was changed: %+v", now)
	}
}

func TestTheAPIChangesAWorkspace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-30")
	s := open(t)
	c := s.script()
	out := c.must("PATCH", api, `{"trustedBotSenders":[{"botId":"B0123456789","channelIds":["C0E2EC0001"]},{"botId":"B0123456780","allChannels":true}]}`)
	const senders = `[{"botId":"B0123456780","channelIds":[],"allChannels":true},{"botId":"B0123456789","channelIds":["C0E2EC0001"]}]`
	same(t, "the workspace", at(out, "installation", "trustedBotSenders"), senders)
	c.must("PATCH", api, `{}`)
	all := c.must("GET", "/api/installations", "")["installations"].([]any)
	if len(all) != 1 || at(all[0], "teamId") != team || at(all[0], "teamName") != "E2E" || at(all[0], "botUserId") != fakeslack.BotUser || at(all[0], "botId") != fakeslack.BotID || at(all[0], "installedBy") != "test" || at(all[0], "installedAt").(float64) < 1e12 {
		t.Errorf("the list is %v", all)
	}
	same(t, "the list", at(all[0], "trustedBotSenders"), senders)
	if one := s.latest(); one.Actor != "token:nightly" || one.Action != "workspace.trustedBots" {
		t.Errorf("recorded %+v", one)
	}

	same(t, "cross-posting", c.must("GET", api+"/cross-post", ""), `{"crossPost":false}`)
	same(t, "cross-posting", c.must("PUT", api+"/cross-post", `{"crossPost":true}`), `{"crossPost":true}`)
	same(t, "cross-posting", c.must("GET", api+"/cross-post", ""), `{"crossPost":true}`)

	model := c.must("PUT", api+"/model", `{"key":"opus","effort":"high","codingKey":"sonnet"}`)
	same(t, "the model", model, `{"effective":"opus","source":"workspace","available":true,"channel":null,"workspace":"opus","deployment":"sonnet","channelEffort":null,"workspaceEffort":"high",
		"channelCoding":null,"workspaceCoding":"sonnet","channelPlanning":null,"workspacePlanning":null,"keys":["sonnet","opus"],"labels":{"sonnet":"Claude Sonnet","opus":"Claude Opus"}}`)
	model = c.must("PUT", api+"/model", `{"key":null,"codingKey":null}`)
	if at(model, "source") != "deployment" || at(model, "effective") != "sonnet" || at(model, "workspaceEffort") != "high" || at(model, "workspaceCoding") != nil {
		t.Errorf("without a model: %v", model)
	}
	same(t, "the prompt", c.must("PUT", api+"/prompt", `{"text":"Be brief."}`), `{"channel":null,"workspace":"Be brief.","maxChars":4000}`)
	same(t, "the prompt", c.must("GET", api+"/prompt", ""), `{"channel":null,"workspace":"Be brief.","maxChars":4000}`)
	same(t, "the prompt", c.must("PUT", api+"/prompt", `{"text":null}`), `{"channel":null,"workspace":null,"maxChars":4000}`)

	link, _ := c.must("POST", "/api/installations/authorize", "")["url"].(string)
	if p := s.visitor().open(s.approved(link, fakeslack.OAuthCode)); p.Status != http.StatusOK {
		t.Errorf("the link for installing: %d", p.Status)
	}
	entries := c.must("GET", "/api/audit?limit=2", "")["entries"].([]any)
	if len(entries) != 2 || at(entries[0], "action") != "workspace.pair" || at(entries[1], "actor") != "token:nightly" || at(entries[1], "target") != team || at(entries[1], "detail", "instructions", "from") != "Be brief." {
		t.Errorf("the record is %v", entries)
	}
	c.must("DELETE", api, "")
	if all := c.must("GET", "/api/installations", "")["installations"].([]any); len(all) != 0 {
		t.Errorf("left are %v", all)
	}
}

func TestTheAPIChangesAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-30", "UIX-41")
	s := open(t)
	c := s.script()
	s.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0002", Name: "partners", Private: true, Shared: true, Members: []string{fakeslack.BotUser}})
	same(t, "the channel", c.must("PUT", api+"/channels/C0E2EC0002", `{"enabled":true}`)["channel"],
		`{"teamId":"T0E2E00001","channelId":"C0E2EC0002","name":"partners","isPrivate":true,"enabled":true,"isTest":false,"isShared":true,"waitsForAdministrator":false}`)
	c.must("PUT", api+"/channels/C0E2EC0002", `{"enabled":false}`)
	out := c.must("GET", api+"/channels", "")
	if all := out["channels"].([]any); len(all) != 2 || at(all[1], "enabled") != false || out["slack"] != nil {
		t.Errorf("the channels are %v", out)
	}
	live := c.must("GET", api+"/channels?live=1", "")
	same(t, "the list of Slack", live["slack"], `[{"id":"C0E2EC0001","name":"alerts","isPrivate":false},{"id":"C0E2EC0002","name":"partners","isPrivate":true}]`)
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.conversations" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	if again := c.must("GET", api+"/channels?live=1", ""); again["slackError"] != nil || again["slackFetchedAt"] != live["slackFetchedAt"] {
		t.Errorf("a second look: %v", again)
	}
	if fresh := c.must("GET", api+"/channels?live=1&refresh=1", ""); fresh["slackError"] != "missing_scope" || fresh["slackFetchedAt"] != live["slackFetchedAt"] {
		t.Errorf("a refresh while Slack fails: %v", fresh)
	}
	s.UI.directory.forget(team)
	if status, out := c.call("GET", api+"/channels?live=1", ""); status != http.StatusBadGateway {
		t.Errorf("without any list: %d %v", status, out)
	}

	const path = api + "/channels/" + rig.Channel
	view := c.must("GET", path+"/tools", "")
	first, _ := view["fingerprint"].(string)
	view = c.must("PUT", path+"/prompt", `{"fingerprint":"`+first+`","text":"Be kind."}`)
	if view["channel"] != "Be kind." || view["fingerprint"] == first {
		t.Errorf("after the prompt: %v", view)
	}
	if status, _ := c.call("PUT", path+"/model", `{"fingerprint":"`+first+`","key":"opus"}`); status != http.StatusConflict {
		t.Errorf("an old fingerprint: %d", status)
	}
	view = c.must("PUT", path+"/model", `{"fingerprint":"`+view["fingerprint"].(string)+`","key":"opus","planningKey":"sonnet"}`)
	if at(view, "model", "channel") != "opus" || at(view, "model", "source") != "channel" || at(view, "model", "channelPlanning") != "sonnet" || at(view, "model", "channelEffort") != nil {
		t.Errorf("after the model: %v", view)
	}
	view = c.must("PUT", path+"/replies", `{"fingerprint":"`+view["fingerprint"].(string)+`","newThreads":true}`)
	if view["autoReplies"] != true || view["newThreads"] != true || at(view, "prompt", "channel") != "Be kind." {
		t.Errorf("after the replies: %v", view)
	}
	connection := s.forge("Forge")
	s.Must(s.Settings.RecordCheck(t.Context(), connection, "The token expired."))
	view = c.must("PUT", path+"/tools/forge", `{"instanceId":"`+connection.ID+`"}`)
	same(t, "the tools", view["tools"], `[{"kind":"forge","instanceId":"`+connection.ID+`","label":"Forge","ready":false,"detail":"The token expired."}]`)
	same(t, "the tools", c.must("DELETE", path+"/tools/forge", "")["tools"], `[]`)
}

func TestTheAPIChangesAConnection(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-30", "UIX-24", "UIX-25")
	s := open(t)
	c := s.script()
	status, out := c.call("POST", api+"/tools", `{"kind":"forge","label":"Forge","note":"Ask first.","settings":{"host":"forge.example.com","projects":["group/project"]},"credential":{"token":"`+secret+`"}}`)
	one := at(out, "instance")
	id, _ := at(one, "id").(string)
	if status != http.StatusCreated || at(one, "checkedAt") == nil {
		t.Fatalf("creating answers %d %v", status, out)
	}
	delete(one.(map[string]any), "checkedAt")
	same(t, "the connection", one, `{"id":"`+id+`","teamId":"T0E2E00001","kind":"forge","label":"Forge","note":"Ask first.","settings":{"host":"forge.example.com","projects":["group/project"]},
		"hasCredential":true,"status":"enabled","ready":true,"detail":null,"warning":null,"assignedTo":[]}`)
	if got := s.held(s.only())["token"]; got != secret {
		t.Error("the credential is not stored")
	}
	one = at(c.must("PUT", api+"/tools/"+id, `{"label":"Our forge","status":"disabled"}`), "instance")
	if at(one, "label") != "Our forge" || at(one, "note") != "Ask first." || at(one, "status") != "disabled" || at(one, "ready") != false || at(one, "settings", "host") != "forge.example.com" {
		t.Errorf("after a change: %v", one)
	}
	if status, _ := c.call("PUT", api+"/tools/"+id, `{"kind":"board"}`); status != http.StatusBadRequest {
		t.Errorf("changing the kind: %d", status)
	}
	off := s.connect(settings.Kind{Name: "gone", Title: "Gone"}, "Gone", nil, nil)
	if all := c.must("GET", api+"/tools", "")["instances"].([]any); len(all) != 2 || at(all[1], "ready") != false || strings.Contains(at(all[0], "id").(string), secret) {
		t.Errorf("the connections are %v", all)
	}
	c.must("DELETE", api+"/tools/"+off.ID, "")
	c.must("DELETE", api+"/tools/"+id, "")
	if all := c.must("GET", api+"/tools", "")["instances"].([]any); len(all) != 0 {
		t.Errorf("left are %v", all)
	}
}
