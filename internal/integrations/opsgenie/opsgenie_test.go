package opsgenie_test

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakehost"
	"lumi/e2e/rig"
	"lumi/internal/integrations/opsgenie"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	host    = "api.opsgenie.com/v2/"
	alpha   = "11111111-1111-4111-8111-111111111111"
	beta    = "22222222-2222-4222-8222-222222222222"
	gamma   = "33333333-3333-4333-8333-333333333333"
	alertID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-1700000000000"
	secret  = "SYNTHETIC ALERT TEXT"
)

var key = settings.Credential{"token": "synthetic-opsgenie-key"}

func data(v string) string { return `{"took":0.1,"requestId":"r","data":` + v + `}` }

func onCall(id, name, who string) string {
	return fmt.Sprintf(`{"_parent":{"id":%q,"name":%q,"enabled":true},"onCallParticipants":[{"id":"u","name":%q,"type":"user"}]}`, id, name, who)
}

func step(minutes int, recipient string) string {
	return fmt.Sprintf(`{"condition":"if-not-acked","notifyType":"default","delay":{"timeAmount":%d,"timeUnit":"minutes"},"recipient":%s}`, minutes, recipient)
}

var account = fakehost.Answers{
	host + "account": data(`{"name":"Synthetic"}`),
	host + "integrations": data(`[{"id":"i1","name":"day_alpha_datadog","teamId":"` + alpha + `"},{"id":"i2","name":"night_beta_datadog","teamId":"` + beta + `"},
		{"id":"i3","name":"day_gamma_datadog","teamId":"` + gamma + `"},{"id":"i4","name":"global_api","teamId":null}]`),
	host + "teams": data(`[{"id":"` + alpha + `","name":"day_alpha","description":"Owns the widget pages"},{"id":"` + beta + `","name":"night_beta","description":"Emergency response"},
		{"id":"` + gamma + `","name":"day_gamma","description":"Owns the gadget pages"}]`),
	host + "escalations": data(`[
		{"id":"e1","name":"alpha_high","ownerTeam":{"id":"` + alpha + `"},"rules":[` + step(0, `{"type":"schedule","id":"s-a","name":"alpha_schedule"}`) + `,` + step(5, `{"type":"team","id":"`+beta+`","name":"night_beta"}`) + `]},
		{"id":"e2","name":"alpha_low","ownerTeam":{"id":"` + alpha + `"},"rules":[{"condition":"if-not-closed","notifyType":"all","delay":{"timeAmount":2,"timeUnit":"hours"},"recipient":{"type":"team","id":"` + alpha + `","name":"day_alpha"}}]},
		{"id":"e3","name":"beta_escalation","ownerTeam":{"id":"` + beta + `"},"rules":[` + step(0, `{"type":"schedule","id":"s-b","name":"beta_schedule"}`) + `,` + step(30, `{"type":"user","id":"u","username":"carol@example.com"}`) + `]},
		{"id":"e4","name":"gamma_escalation","ownerTeam":{"id":"` + gamma + `"},"rules":[` + step(0, `{"type":"schedule","id":"s-c","name":"gamma_schedule"}`) + `,` + step(10, `{"type":"team","id":"`+beta+`","name":"night_beta"}`) + `,` + step(20, `{"type":"team","id":"`+alpha+`","name":"day_alpha"}`) + `]},
		{"id":"e5","name":"alpha_unrouted","ownerTeam":{"id":"` + alpha + `"},"rules":[` + step(0, `{"type":"schedule","id":"s-d","name":"spare_schedule"}`) + `]}]`),
	host + "schedules/on-calls": data(`[` + strings.Join([]string{
		onCall("s-a", "alpha_schedule", "alice@example.com"), onCall("s-b", "beta_schedule", "bob@example.com"), onCall("s-c", "gamma_schedule", "carol@example.com"),
		onCall("s-d", "spare_schedule", "erin@example.com"), `{"_parent":{"id":"s-x","name":"orphan","enabled":false},"onCallParticipants":[{"name":"dave@example.com","type":"user"},{"name":"contractors","type":"team"}]}`}, ",") + `]`),
	host + "teams/" + alpha + "/routing-rules": data(`[
		{"name":"Default Rule","isDefault":true,"order":1,"criteria":{"type":"match-all","conditions":[]},"timezone":"Europe/Berlin","timeRestriction":{"type":"time-of-day","restriction":{"startHour":9,"startMin":0,"endHour":17,"endMin":30}},"notify":{"type":"escalation","id":"e2","name":"alpha_low"}},
		{"name":"high","isDefault":false,"order":0,"timezone":"Europe/Berlin","criteria":{"type":"match-all-conditions","conditions":[
			{"field":"extra-properties","key":"env","not":true,"operation":"equals","expectedValue":"test","order":1},{"field":"priority","not":false,"operation":"less-than","expectedValue":"P4","order":0}]},"notify":{"type":"escalation","id":"e1","name":"alpha_high"}}]`),
	host + "teams/" + beta + "/routing-rules": data(`[
		{"name":"weekend","order":0,"criteria":{"type":"match-any-condition","conditions":[{"field":"tags","operation":"contains","expectedValue":"shop"},{"field":"message","operation":"is-empty"}]},"timezone":"UTC",
			"timeRestriction":{"type":"weekday-and-time-of-day","restrictions":[{"startDay":"saturday","startHour":0,"startMin":0,"endDay":"sunday","endHour":23,"endMin":59}]},"notify":{"type":"none"}},
		{"name":"Default Rule","isDefault":true,"order":1,"criteria":{"type":"match-all"},"notify":{"type":"escalation","id":"e3","name":"beta_escalation"}}]`),
	host + "teams/" + gamma + "/routing-rules": data(`[{"name":"Default Rule","isDefault":true,"order":0,"criteria":{"type":"match-all"},"notify":{"type":"escalation","id":"e4","name":"gamma_escalation"}}]`),
	host + "policies/alert": func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("teamId") == alpha {
			io.WriteString(w, data(`[{"name":"off","enabled":false,"order":0},{"name":"second","enabled":true,"order":2},{"name":"first","enabled":true,"order":1}]`))
			return
		}
		io.WriteString(w, data(`[]`))
	},
}

func use(t *testing.T, more fakehost.Answers) (*rig.Desk, *fakehost.Log) {
	answers := maps.Clone(account)
	maps.Copy(answers, more)
	web, log := fakehost.Serve(t, answers)
	return rig.New(t).Use(opsgenie.Integration(web), nil, key), log
}

func TestTheConnectionIsAKeyThatIsChecked(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-1", "OPG-2")
	desk, _ := use(t, nil)
	if got := desk.Check(); got.Problem != "" || got.CheckedAt == nil {
		t.Errorf("a good key shows %+v", got)
	}
	for status, says := range map[int]string{
		401: "Opsgenie does not accept the credential of this connection (401). It says: API Key does not exist",
		403: "Opsgenie does not allow this to the account of this connection (403). It says: API Key does not exist",
		422: "Opsgenie refused the request (422). It says: API Key does not exist",
	} {
		desk, _ := use(t, fakehost.Answers{host + "account": func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
			io.WriteString(w, `{"message":"API Key does not exist","took":0}`)
		}})
		if got := desk.Check(); got.Problem != says {
			t.Errorf("a key answered with %d shows %q", status, got.Problem)
		}
	}
	desk, _ = use(t, fakehost.Answers{host + "account": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }})
	if err := desk.Box.Check(t.Context(), desk.Connection); err == nil {
		t.Error("a failing service counts as an answer")
	}
}

func TestOpsgenieIsOnlyRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-3")
	desk, log := use(t, fakehost.Answers{host + "alerts": data(`[{"id":"` + alertID + `"}]`), host + "alerts/" + alertID: data(`{}`), host + "alerts/" + alertID + "/logs": data(`[]`)})
	desk.Check()
	desk.Call("opsgenie_routing", `{"target":"day_gamma"}`)
	desk.Call("opsgenie_alert_status", `{"alert":"some-alias"}`)
	seen := log.Take()
	if len(seen) != 13 {
		t.Errorf("%d requests", len(seen))
	}
	for _, r := range seen {
		if r.Method != "GET" || r.Body != "" || r.Host != "api.opsgenie.com" || r.Authorization != "GenieKey synthetic-opsgenie-key" {
			t.Errorf("a request %+v", r)
		}
	}
}

type routing struct {
	Resolved   *string
	Candidates []string
	Note       string
	At         string
	Truncated  string
	OnCall     []struct {
		Schedule string
		Enabled  bool
		OnCall   []string
	}
	Teams       []struct{ Team, FollowedFrom string }
	NotFollowed []string
}

func (r routing) people() []string {
	var out []string
	for _, s := range r.OnCall {
		out = append(out, s.OnCall...)
	}
	return out
}

func TestATeamIsFound(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-4", "OPG-5", "OPG-9")
	desk, _ := use(t, nil)
	for target, want := range map[string]struct {
		resolved   string
		candidates []string
		people     []string
	}{
		"@opsgenie-day_alpha_datadog": {"team day_alpha (by integration day_alpha_datadog)", nil, []string{"alice@example.com", "bob@example.com"}},
		"Day_Alpha":                   {"team day_alpha (by team)", nil, []string{"alice@example.com", "bob@example.com"}},
		"spare_schedule":              {"team day_alpha (by schedule)", nil, []string{"alice@example.com", "bob@example.com", "erin@example.com"}},
		"orphan":                      {"schedule orphan (no single owning team found)", nil, []string{"dave@example.com", "team contractors"}},
		"emergency":                   {"team night_beta (by search)", nil, []string{"bob@example.com"}},
		"day_":                        {"", []string{"team day_alpha", "team day_gamma"}, nil},
		"nothing":                     {"", []string{}, nil},
		"@opsgenie-":                  {"", []string{}, nil},
	} {
		input, _ := json.Marshal(map[string]string{"target": target})
		var got routing
		desk.Read("opsgenie_routing", string(input), &got)
		if want.resolved == "" {
			said := map[bool]string{true: "No Opsgenie integration, team or schedule matches.", false: "2 matches; nothing was resolved."}[len(want.candidates) == 0]
			if got.Resolved != nil || !slices.Equal(got.Candidates, want.candidates) || !strings.HasPrefix(got.Note, said) || got.Teams != nil {
				t.Errorf("%s gives %+v", target, got)
			}
		} else if got.Resolved == nil || *got.Resolved != want.resolved || !slices.Equal(got.people(), want.people) {
			t.Errorf("%s gives %+v with %q", target, got, got.people())
		}
	}
	teams := make([]string, 9)
	for i := range teams {
		teams[i] = fmt.Sprintf(`{"id":"%08d-1111-4111-8111-111111111111","name":"shop_%d"}`, i, i)
	}
	desk, _ = use(t, fakehost.Answers{host + "teams": data("[" + strings.Join(teams, ",") + "]")})
	var got routing
	desk.Read("opsgenie_routing", `{"target":"shop"}`, &got)
	if len(got.Candidates) != 5 || !strings.HasPrefix(got.Note, "9 matches;") {
		t.Errorf("nine teams give %+v", got)
	}
	shared := strings.Replace(account[host+"escalations"].(string), `"ownerTeam":{"id":"`+gamma+`"},"rules":[`, `"ownerTeam":{"id":"`+gamma+`"},"rules":[`+step(1, `{"type":"schedule","id":"s-a"}`)+`,`, 1)
	desk, _ = use(t, fakehost.Answers{host + "escalations": shared})
	got = routing{}
	desk.Read("opsgenie_routing", `{"target":"alpha_schedule"}`, &got)
	if got.Resolved == nil || *got.Resolved != "schedule alpha_schedule (no single owning team found)" || !slices.Equal(got.people(), []string{"alice@example.com"}) {
		t.Errorf("a schedule of two teams gives %+v", got)
	}
}

func TestTheRoutingOfATeam(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-6", "OPG-7")
	desk, _ := use(t, nil)
	got := desk.Call("opsgenie_routing", `{"target":"day_alpha"}`).Text
	want := `{"target":"day_alpha","resolved":"team day_alpha (by team)","at":"now","teams":[` +
		`{"team":"day_alpha","description":"Owns the widget pages","routingRules":[` +
		`{"name":"high","default":false,"when":"priority less than P4 and extra-properties[env] not equals test","notifies":"escalation alpha_high"},` +
		`{"name":"Default Rule","default":true,"when":"every alert","timeRestriction":"every day 09:00 to 17:30 (Europe/Berlin)","notifies":"escalation alpha_low"}],` +
		`"escalations":[{"name":"alpha_high","steps":[{"delayMinutes":0,"condition":"if-not-acked","notifyType":"default","recipient":{"type":"schedule","name":"alpha_schedule"}},{"delayMinutes":5,"condition":"if-not-acked","notifyType":"default","recipient":{"type":"team","name":"night_beta"}}]},` +
		`{"name":"alpha_low","steps":[{"delayMinutes":120,"condition":"if-not-closed","notifyType":"all","recipient":{"type":"team","name":"day_alpha"}}]}],"enabledAlertPolicies":["first","second"]},` +
		`{"team":"night_beta","followedFrom":"day_alpha","description":"Emergency response","routingRules":[` +
		`{"name":"weekend","default":false,"when":"tags contains shop or message is empty","timeRestriction":"saturday 00:00 to sunday 23:59 (UTC)","notifies":"no one"},` +
		`{"name":"Default Rule","default":true,"when":"every alert","notifies":"escalation beta_escalation"}],` +
		`"escalations":[{"name":"beta_escalation","steps":[{"delayMinutes":0,"condition":"if-not-acked","notifyType":"default","recipient":{"type":"schedule","name":"beta_schedule"}},{"delayMinutes":30,"condition":"if-not-acked","notifyType":"default","recipient":{"type":"user","name":"carol@example.com"}}]}],"enabledAlertPolicies":[]}],` +
		`"onCall":[{"schedule":"alpha_schedule","enabled":true,"onCall":["alice@example.com"]},{"schedule":"beta_schedule","enabled":true,"onCall":["bob@example.com"]}],"note":"Routing rules apply in order`
	if !strings.HasPrefix(got, want) {
		t.Errorf("the routing is %s", got)
	}
	var other routing
	desk.Read("opsgenie_routing", `{"target":"day_gamma"}`, &other)
	if len(other.Teams) != 2 || other.Teams[1].Team != "night_beta" || !slices.Equal(other.NotFollowed, []string{"day_alpha"}) {
		t.Errorf("two further teams give %+v", other)
	}
}

func TestWhoIsOnCallAtATime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-8")
	desk, log := use(t, nil)
	asked := func(at time.Time, layout string) (string, []string) {
		result := desk.Call("opsgenie_routing", fmt.Sprintf(`{"target":"orphan","at":%q}`, at.Format(layout)))
		var dates []string
		for _, r := range log.Take() {
			if r.Path == "/v2/schedules/on-calls" {
				if r.Query["flat"][0] != "false" {
					t.Errorf("it asks %v", r.Query)
				}
				dates = r.Query["date"]
			}
		}
		return result.Text, dates
	}
	berlin := time.FixedZone("", 2*60*60)
	tonight := time.Now().Add(5 * time.Hour).In(berlin).Truncate(time.Minute)
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04Z07:00"} {
		text, dates := asked(tonight, layout)
		if want := tonight.UTC().Format("2006-01-02T15:04:05.000Z"); !slices.Equal(dates, []string{want}) || !strings.Contains(text, `"at":"`+tonight.UTC().Format(time.RFC3339)+`"`) {
			t.Errorf("tonight asks for %q and gives %s", dates, text)
		}
	}
	for _, at := range []time.Time{time.Now().Add(-time.Hour), time.Now().AddDate(0, 0, 91)} {
		if text, dates := asked(at, time.RFC3339); text != "at must be from now to 90 days ahead; past on-call is not available" || dates != nil {
			t.Errorf("%s gives %s", at, text)
		}
	}
	if text, _ := asked(tonight, time.DateTime); text != "at must be an ISO 8601 time with a zone, such as Z" {
		t.Errorf("a time without a zone gives %s", text)
	}
}

func TestTheStateOfAnAlert(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-10", "OPG-11")
	logs := `[
		{"log":"Rule[3] -> Received push notification on Alice Phone 15","type":"alertRecipient","owner":"alice@example.com","createdAt":"T8"},
		{"log":"Rule[2] -> Sent Alice-Work-Laptop notification","type":"alertRecipient","owner":"alice@example.com","createdAt":"T7"},
		{"log":"Viewed on Alice Phone 15 (app 9.1)","type":"alertRecipient","owner":"alice@example.com","createdAt":"T6"},
		{"log":"Alert acknowledged via Web with note: ` + secret + `","type":"alertAction","owner":"alice@example.com","createdAt":"T5"},
		{"log":"` + secret + ` is the plan","type":"note","owner":"alice@example.com","createdAt":"T4"},
		{"log":"Added note: ` + secret + `","type":"alertAction","owner":"alice@example.com","createdAt":"T3"},
		{"log":"{runbook=` + secret + `} added to details","type":"alertAction","owner":"System","createdAt":"T2"},
		{"log":"[runbook] Removed From Details","type":"alertAction","owner":"System","createdAt":"T2"},
		{"log":"Alert created via Datadog","type":"system","owner":"System","createdAt":"T1"}]`
	alert := data(`{"id":"` + alertID + `","tinyId":"4242","alias":"dd-1","message":"` + secret + `","description":"` + secret + `","details":{"k":"` + secret + `"},"tags":["` + secret + `"],
		"status":"open","acknowledged":true,"snoozed":false,"createdAt":"T1","updatedAt":"T9","ownerTeamId":"` + alpha + `","responders":[{"type":"team","id":"` + alpha + `"},{"type":"user","id":"u9"}]}`)
	desk, log := use(t, fakehost.Answers{
		host + "alerts/4242": alert, host + "alerts/4242/logs": data(logs), host + "alerts/" + alertID: alert, host + "alerts/" + alertID + "/logs": data(logs),
		host + "alerts": func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("query") == `alias:"dd-1"` && r.URL.Query().Get("limit") == "1" {
				io.WriteString(w, data(`[{"id":"`+alertID+`"}]`))
				return
			}
			io.WriteString(w, data(`[]`))
		},
	})
	want := `{"alert":"4242","status":"open","acknowledged":true,"snoozed":false,"ownerTeam":"day_alpha","responders":["team day_alpha","user"],"createdAt":"T1","updatedAt":"T9","log":[` +
		`{"time":"T8","type":"alertRecipient","text":"received push notification","owner":"alice@example.com"},` +
		`{"time":"T7","type":"alertRecipient","text":"recipient event","owner":"alice@example.com"},` +
		`{"time":"T6","type":"alertRecipient","text":"viewed","owner":"alice@example.com"},` +
		`{"time":"T5","type":"alertAction","text":"Alert acknowledged via Web (note omitted)","owner":"alice@example.com"},` +
		`{"time":"T4","type":"note","text":"note or comment added","owner":"alice@example.com"},` +
		`{"time":"T3","type":"alertAction","text":"note or comment added","owner":"alice@example.com"},` +
		`{"time":"T1","type":"system","text":"Alert created via Datadog","owner":"System"}],"note":"Only the human response`
	for _, ref := range []string{"4242", " " + alertID, "dd-1", "https://example.app.opsgenie.com/alert/detail/" + alertID + "/details", "https://app.eu.opsgenie.com/alert/detail/4242"} {
		log.Take()
		got := desk.Call("opsgenie_alert_status", fmt.Sprintf(`{"alert":%q}`, ref))
		if !strings.HasPrefix(got.Text, want) || strings.Contains(got.Text, secret) {
			t.Errorf("%s gives %s", ref, got.Text)
		}
		for _, r := range log.Take() {
			kind := map[bool]string{true: "tiny", false: "id"}[strings.Contains(r.Path, "4242")]
			if strings.HasPrefix(r.Path, "/v2/alerts/") && r.Query["identifierType"][0] != kind || strings.HasSuffix(r.Path, "/logs") && (r.Query["limit"][0] != "10" || r.Query["order"][0] != "desc") {
				t.Errorf("%s asks %s %v", ref, r.Path, r.Query)
			}
		}
	}
	if got := desk.Call("opsgenie_alert_status", `{"alert":"dd-2"}`); !strings.Contains(got.Text, `"found":false`) {
		t.Errorf("an unknown alias gives %s", got.Text)
	}
	log.Take()
	for _, ref := range []string{"https://app.opsgenie.com.example.com/alert/detail/4242", "http://app.opsgenie.com/alert/detail/4242", "https://app.opsgenie.com/alert/detail/../teams", "https://u:p@app.opsgenie.com/alert/detail/4242", "../teams", `x" OR status:open`, "4242?x=1"} {
		if got := desk.Call("opsgenie_alert_status", fmt.Sprintf(`{"alert":%q}`, ref)); !got.Error || !strings.HasPrefix(got.Text, "alert must be an Opsgenie alert link") || len(log.Take()) > 0 {
			t.Errorf("%s gives %s", ref, got.Text)
		}
	}
}

func TestTheShortLinkOfAnAlert(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-15")
	desk, log := use(t, fakehost.Answers{
		host + "alerts/" + alertID:           data(`{"id":"` + alertID + `","tinyId":"4242","status":"open"}`),
		host + "alerts/" + alertID + "/logs": data(`[]`),
	})
	ask := func(ref string) tool.Result {
		return desk.Call("opsgenie_alert_status", fmt.Sprintf(`{"alert":%q}`, ref))
	}
	direct := ask(alertID)
	asked := log.Take()
	if !strings.HasPrefix(direct.Text, `{"alert":"4242","status":"open"`) || len(asked) != 3 {
		t.Fatalf("the ID gives %s with %d requests", direct.Text, len(asked))
	}
	for _, ref := range []string{"https://opsg.in/a/i/exampleorg/" + alertID, " https://opsg.in/a/i/example-org-2/" + alertID + "\n"} {
		if got := ask(ref); got.Error || got.Text != direct.Text {
			t.Errorf("%q gives %s", ref, got.Text)
		}
		if seen := log.Take(); !reflect.DeepEqual(seen, asked) {
			t.Errorf("%q asks %+v, the ID asks %+v", ref, seen, asked)
		}
	}
	for _, ref := range []string{
		"http://opsg.in/a/i/exampleorg/" + alertID,
		"https://opsg.in.example.com/a/i/exampleorg/" + alertID,
		"https://evil.opsg.in/a/i/exampleorg/" + alertID,
		"https://u:p@opsg.in/a/i/exampleorg/" + alertID,
		"https://opsg.in:444/a/i/exampleorg/" + alertID,
		"https://example.app.opsgenie.com/a/i/exampleorg/" + alertID,
		"https://opsg.in/alert/detail/" + alertID,
		"https://opsg.in/a/i/../" + alertID,
		"https://opsg.in/a/i/exampleorg%2F" + alertID,
		"https://opsg.in/a/i/exampleorg/" + alertID + "/../teams",
		"https://opsg.in/a/i/exampleorg/" + alertID + "?x=1",
		"https://opsg.in/a/i/exampleorg/" + alertID + "#x",
		"https://opsg.in/a/i/exampleorg/" + strings.TrimSuffix(alertID, "-1700000000000"),
		"https://opsg.in/a/abc123",
	} {
		got := ask(ref)
		if seen := log.Take(); !got.Error || len(seen) > 0 {
			t.Errorf("%s gives %s with %d requests", ref, got.Text, len(seen))
		}
		if !strings.HasPrefix(got.Text, "alert must be an Opsgenie alert link") {
			t.Errorf("%s is refused with %s", ref, got.Text)
		}
		for _, way := range []string{"https://<account>.app.opsgenie.com/alert/detail/<id>", "https://opsg.in/a/i/<account>/<id>", "pass the alert's number"} {
			if !strings.Contains(got.Text, way) {
				t.Errorf("the refusal of %s does not name %s: %s", ref, way, got.Text)
			}
		}
	}
}

func TestPeopleAreNamedAndNeverPaged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-12")
	desk, _ := use(t, nil)
	tools := desk.Tools()
	if len(tools) != 2 {
		t.Fatalf("%d tools", len(tools))
	}
	for _, one := range tools {
		if !strings.Contains(one.Description, "name them, never @-mention or page them") || one.Writes {
			t.Errorf("%s is described as %s", one.Name, one.Description)
		}
	}
	if got := desk.Call("opsgenie_routing", `{"target":"day_alpha"}`); !strings.Contains(got.Text, "name people, never @-mention or page them") {
		t.Errorf("the answer does not say it: %s", got.Text)
	}
}

func TestLongAnswersAreShortened(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-13")
	long := strings.Repeat("n", 400)
	var steps, schedules []string
	for i := range 300 {
		steps = append(steps, step(i, fmt.Sprintf(`{"type":"schedule","id":"s-%d","name":"x"}`, i)))
		schedules = append(schedules, onCall(fmt.Sprintf("s-%d", i), long, long))
	}
	desk, _ := use(t, fakehost.Answers{
		host + "escalations":          data(`[{"id":"e4","name":"e","ownerTeam":{"id":"` + gamma + `"},"rules":[` + strings.Join(steps, ",") + `]}]`),
		host + "schedules/on-calls":   data("[" + strings.Join(schedules, ",") + "]"),
		host + "alerts/4242":          data(`{"tinyId":"4242"}`),
		host + "alerts/4242/logs":     data(`[{"log":"` + long + `","type":"system","owner":"` + long + `"}]`),
		host + "teams/" + gamma + "/": nil,
	})
	var got routing
	desk.Read("opsgenie_routing", `{"target":"day_gamma"}`, &got)
	if len(got.OnCall) < 20 || len(got.OnCall) >= 300 || got.Truncated != "the answer was shortened to fit; ask a narrower question" || len(got.OnCall[0].OnCall[0]) != 200+len("…") {
		t.Errorf("%d schedules arrive, marked %q", len(got.OnCall), got.Truncated)
	}
	var alert struct {
		Log []struct{ Text, Owner string }
	}
	desk.Read("opsgenie_alert_status", `{"alert":"4242"}`, &alert)
	if len(alert.Log[0].Text) != 300+len("…") || len(alert.Log[0].Owner) != 200+len("…") {
		t.Errorf("a long entry arrives as %+v", alert.Log[0])
	}
}

func TestWhatOpsgenieLeavesOutIsUnknown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPG-14", "OPG-5", "SVC-7")
	desk, _ := use(t, fakehost.Answers{
		host + "teams":              data(`[{"id":"` + alpha + `","name":"day_alpha"},{"id":"` + alpha + `","name":"day_alpha"}]`),
		host + "schedules/on-calls": data(`[{"_parent":{"id":"s-a","name":"alpha_schedule"}},{"_parent":{"id":"s-x","name":"orphan"}},{"_parent":{"id":"s-x","name":"orphan"}}]`),
		host + "escalations": data(`[{"id":"e1","name":"alpha_high","rules":[
			{"delay":{"timeUnit":"minutes"},"recipient":{"type":"schedule","id":"s-a"}},{"delay":{"timeAmount":30,"timeUnit":"seconds"}},{"delay":{"timeAmount":1,"timeUnit":"days"}}]}]`),
		host + "alerts/4242":      data(`{"status":"open"}`),
		host + "alerts/4242/logs": data(`null`),
	})
	if got := desk.Call("opsgenie_alert_status", `{"alert":"4242"}`).Text; !strings.HasPrefix(got, `{"alert":"4242","status":"open","acknowledged":null,"snoozed":null,"ownerTeam":null,"responders":[],"createdAt":"","updatedAt":"","log":[],`) {
		t.Errorf("an alert without its state gives %s", got)
	}
	got := desk.Call("opsgenie_routing", `{"target":"day_alpha"}`).Text
	for _, want := range []string{`"resolved":"team day_alpha (by team)"`, `"delayMinutes":null,"condition":"","notifyType":"","recipient":{"type":"schedule"`, `"onCall":[{"schedule":"alpha_schedule","enabled":null,"onCall":[]}]`} {
		if !strings.Contains(got, want) {
			t.Errorf("the routing lacks %s: %s", want, got)
		}
	}
	if strings.Count(got, `"delayMinutes":null`) != 2 || !strings.Contains(got, `"delayMinutes":1440`) {
		t.Errorf("the delays are told as %s", got)
	}
	if got := desk.Call("opsgenie_routing", `{"target":"orphan"}`).Text; !strings.Contains(got, `"resolved":"schedule orphan (no single owning team found)"`) {
		t.Errorf("a schedule that is listed twice gives %s", got)
	}
	for _, path := range []string{"integrations", "teams", "schedules/on-calls", "teams/" + alpha + "/routing-rules", "policies/alert"} {
		desk, _ := use(t, fakehost.Answers{host + path: `{"message":"try later","took":0.1}`})
		if got := desk.Call("opsgenie_routing", `{"target":"day_alpha"}`); !got.Error || got.Text != "Opsgenie gave an answer without data, so nothing is known" {
			t.Errorf("without %s the routing is %s", path, got.Text)
		}
	}
}
