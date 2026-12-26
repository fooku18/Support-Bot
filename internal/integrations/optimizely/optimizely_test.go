package optimizely_test

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/rig"
	"lumi/internal/integrations/optimizely"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	v2     = "api.optimizely.com/v2/"
	flags  = "api.optimizely.com/flags/v1/projects/"
	banner = flags + "1001/flags/shop_banner"
	user   = "U-PERSONAL-123"
	email  = "someone@example.org"
)

var token = settings.Credential{"token": "synthetic-optimizely-token"}

const rules = `{
	"banner_test":{"key":"banner_test","name":"Banner test","type":"a/b","status":"running","enabled":true,"audience_conditions":["or",{"audience_id":301}],"audience_ids":[301],"percentage_included":5000,
		"variations":{"b":{"key":"b","percentage_included":3333},"a":{"key":"a","percentage_included":6667}},"allow_list":{"` + user + `":{"user_id":"` + user + `","variation":{"key":"b"}}},
		"metrics":[{"display_title":"Clicks","event_id":11},{"event_id":12}],"hypothesis":"More clicks","layer_experiment_id":7001,"created_time":"2026-11-01T00:00:00Z","updated_time":"2026-11-02T00:00:00Z","fetch_results_ui_url":"https://app.optimizely.com/r/7001"},
	"banner_rollout":{"key":"banner_rollout","name":"Rollout","type":"targeted_delivery","status":"running","enabled":true,"audience_conditions":[],"audience_ids":[302],"percentage_included":10000,"variations":{"a":{"key":"a","percentage_included":10000}},"allow_list":{},"metrics":[],"layer_experiment_id":7002}}`

var shop = fakehost.Answers{
	v2 + "projects": `[{"id":1002,"name":"App","description":"","status":"active","is_flags_enabled":true},
		{"id":1001,"name":"Shop","description":"The web shop\n  and its views","status":"active","is_flags_enabled":true},
		{"id":1003,"name":"Web","status":"active","is_flags_enabled":false},{"id":1004,"name":"Old","status":"archived","is_flags_enabled":true},{"id":1005,"name":"Closed","status":"active","is_flags_enabled":true},{"name":"Nameless","status":"active","is_flags_enabled":true}]`,
	flags + "1001/environments": `{"items":[{"key":"production","archived":false},{"key":"development","archived":false},{"key":"testing","archived":true}]}`,
	flags + "1002/environments": `{"items":[{"key":"production","archived":false}]}`,
	flags + "1003/environments": `{"items":[{"key":"production","archived":false}]}`,
	flags + "1004/environments": `{"items":[{"key":"production","archived":false}]}`,
	flags + "1005/environments": answering(http.StatusForbidden),
	flags + "1001/flags": `{"total_count":2,"items":[
		{"key":"shop_banner_old","name":"Old banner","archived":false,"environments":{"production":{"enabled":false,"status":"paused","rules_detail":[]}}},
		{"key":"shop_banner","name":"Banner","archived":false,"environments":{"development":{"enabled":false,"status":"draft"},"production":{"enabled":true,"status":"running","rules_detail":[{"key":"banner_test","type":"a/b","status":"running","enabled":true,"traffic_allocation":5000,"primary_metric":"Clicks","days_running":3}]}}}]}`,
	banner: `{"id":501,"key":"shop_banner","name":"Banner","description":"The shop banner","archived":false,"created_by_user_email":"owner@example.com","created_time":"2026-10-01T00:00:00Z","updated_time":"2026-11-02T00:00:00Z",
		"variable_definitions":{"banner_text":{"key":"banner_text","type":"string","default_value":"Hello"}},
		"environments":{"production":{"enabled":true,"status":"running","rules_detail":[]},"development":{"enabled":false,"status":"paused","rules_detail":[{"key":"banner_dev","type":"a/b","status":"paused"}]},"testing":{"enabled":false,"status":"paused"}}}`,
	banner + "/environments/production/ruleset":  `{"id":9001,"enabled":true,"default_variation_key":"off","updated_time":"2026-11-02T00:00:00Z","rule_priorities":["banner_test","banner_rollout"],"rules":` + rules + `}`,
	banner + "/environments/development/ruleset": `{"id":9002,"enabled":false,"rule_priorities":[],"rules":{}}`,
	banner + "/variations":                       `{"items":[{"key":"a","name":"A","enabled":true,"variables":{"banner_text":{"value":"Hi"},"size":7}},{"key":"off","name":"Off","enabled":false,"variables":{}}]}`,
	v2 + "audiences/301":                         `{"name":"Testers in DE","conditions":"[\"and\",[\"or\",{\"name\":\"x-storefront\",\"match_type\":\"exact\",\"value\":\"de\"}],[\"not\",[\"or\",{\"name\":\"user_id\",\"value\":\"` + user + `\"}]],[\"or\",{\"name\":\"plan\",\"match_type\":\"exists\"},{\"name\":\"age\",\"match_type\":\"gt\",\"value\":30}]]"}`,
	v2 + "audiences/302":                         `{"name":"Staff","conditions":"[\"or\",{\"name\":\"email\",\"match_type\":\"substring\",\"value\":\"` + email + `\"},{\"name\":\"ip\",\"value\":\"203.0.113.5\"},{\"name\":\"clientIp\",\"value\":\"203.0.113.6\"},{\"name\":\"zip\",\"value\":\"10115\"}]"}`,
	v2 + "experiments/7001/results": `{"start_time":"2026-11-01T00:00:00Z","last_calculated_time":"2026-11-03T00:00:00Z","is_stale":false,"confidence_threshold":0.9,
		"reach":{"total_count":200,"variations":{"1":{"name":"a","count":100,"variation_reach":0.5}}},
		"metrics":[{"name":"Clicks","aggregator":"unique","scope":"visitor","winning_direction":"increasing","results":{
			"1":{"name":"b","is_baseline":false,"samples":100,"value":12,"lift":{"value":0.2,"confidence_interval":[0.1,null],"significance":0.95,"is_significant":true,"lift_status":"better","visitors_remaining":0}},
			"2":{"name":"a","is_baseline":true,"samples":100,"value":10,"rate":0.1,"lift":{}}}}]}`,
	v2 + "changes": `[{"created":"2026-11-02T00:00:00Z","environment":{"key":"production"},"entity":{"type":"ruleset","name":"banner rules","api_url":"https://api.optimizely.com/v2/projects/1001/flags/shop_banner/rules/production/edit/x"},"summary":"Updated ruleset","source":"ui","user":{"email":"editor@example.com"},"changes":[
		{"property":"enabled","before":false,"after":true},{"property":"percentage_included","before":0,"after":2500},{"property":"traffic_allocation","before":[],"after":[{"entity_id":"1"}]},
		{"property":"rules","before":{"banner_test":{"enabled":false,"percentage_included":0,"variations":{"a":{"percentage_included":5000}}},"quiet":{"enabled":true}},"after":{"banner_test":{"enabled":true,"percentage_included":5000,"allow_list":{"` + user + `":{}},"variations":{"a":{"percentage_included":5000}}},"quiet":{"enabled":true,"allow_list":{"` + user + `":{}}}}},
		{"property":"audience_conditions","before":"[]","after":"` + email + `"},{"property":"updated_time","before":"x","after":"y"}]}]`,
}

func use(t *testing.T, more fakehost.Answers) (*rig.Desk, *fakehost.Log) {
	answers := maps.Clone(shop)
	maps.Copy(answers, more)
	web, log := fakehost.Serve(t, answers)
	return rig.New(t).Use(optimizely.Integration(web), nil, token), log
}

func answering(status int) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, `{"message":"no"}`)
	}
}

func TestATokenServesItsProjects(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-1", "OPT-2")
	desk, _ := use(t, nil)
	if got := desk.Check(); got.Problem != "" || got.CheckedAt == nil {
		t.Errorf("a good token shows %+v", got)
	}
	got := desk.Call("optimizely_search", `{"query":""}`)
	if want := `{"projects":[{"project":"App","projectId":"1002","environments":["production"]},{"project":"Shop","projectId":"1001","description":"The web shop and its views","environments":["production","development"]}]}`; got.Text != want {
		t.Errorf("the projects are %s", got.Text)
	}
	many := []string{}
	more := fakehost.Answers{}
	for i := range 12 {
		many = append(many, fmt.Sprintf(`{"id":%d,"name":"P%02d","status":"active","is_flags_enabled":true}`, 2000+i, i))
		more[fmt.Sprintf("%s%d/environments", flags, 2000+i)] = `{"items":[{"key":"production"}]}`
	}
	more[v2+"projects"] = "[" + strings.Join(many, ",") + "]"
	desk, _ = use(t, more)
	var listed struct{ Projects []struct{ Project string } }
	desk.Read("optimizely_search", `{"query":" "}`, &listed)
	if len(listed.Projects) != 10 || listed.Projects[9].Project != "P09" {
		t.Errorf("of twelve projects it serves %v", listed.Projects)
	}
	for says, answer := range map[string]any{
		"Optimizely does not accept the credential of this connection (401). It says: no": answering(401),
		"The token can read no active Optimizely project with feature flags.":             `[]`,
	} {
		desk, _ := use(t, fakehost.Answers{v2 + "projects": answer})
		if got := desk.Check(); got.Problem != says {
			t.Errorf("it shows %q instead of %q", got.Problem, says)
		}
	}
	for _, broken := range []string{v2 + "projects", flags + "1001/environments"} {
		desk, _ = use(t, fakehost.Answers{broken: answering(500)})
		if err := desk.Box.Check(t.Context(), desk.Connection); err == nil {
			t.Errorf("a failing %s counts as an answer", broken)
		}
	}
}

func TestOptimizelyIsOnlyRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-3")
	desk, log := use(t, nil)
	desk.Check()
	desk.Call("optimizely_search", `{"query":"banner","project":"Shop"}`)
	desk.Call("optimizely_flag", `{"flagKey":"shop_banner","project":"1001"}`)
	desk.Call("optimizely_results", `{"flagKey":"shop_banner","project":"1001"}`)
	desk.Call("optimizely_changes", `{"flagKey":"shop_banner","project":"1001"}`)
	seen := log.Take()
	if len(seen) != 4+1+5+2+4 {
		t.Errorf("%d requests", len(seen))
	}
	for _, r := range seen {
		if r.Method != "GET" || r.Body != "" || r.Host != "api.optimizely.com" || r.Authorization != "Bearer synthetic-optimizely-token" {
			t.Errorf("a request %+v", r)
		}
	}
}

func TestTheDescriptionsNameTheProjects(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-4")
	desk, log := use(t, nil)
	const note = " Projects: App (1002; environments production); Shop (1001; The web shop and its views; environments production, development). Name the project when it is not obvious."
	named := func() int {
		n := 0
		for _, one := range desk.Tools() {
			if strings.HasSuffix(one.Description, note) {
				n++
			}
		}
		return n
	}
	if n := named(); n != 0 || len(log.Take()) != 0 {
		t.Errorf("before the check %d tools name the projects", n)
	}
	if got := desk.Call("optimizely_search", `{"query":"banner","project":"shop"}`); got.Error {
		t.Errorf("before the check a search fails: %s", got.Text)
	}
	desk.Check()
	log.Take()
	if n := named(); n != 4 || len(log.Take()) != 0 {
		t.Errorf("after the check %d tools name the projects", n)
	}
	_, err := desk.Settings.SaveConnection(t.Context(), rig.Actor, desk.Connection.TeamID, desk.Connection.ID, optimizely.Integration(nil).Kind, settings.Edit{Credential: settings.Credential{"token": "another-synthetic-token"}})
	desk.Must(err)
	if n := named(); n != 0 {
		t.Errorf("after a change %d tools name the projects of the old token", n)
	}
}

func TestAProjectIsChosen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-5")
	desk, log := use(t, nil)
	desk.Check()
	for given, want := range map[string]string{
		`"project":"1001"`:  "",
		`"project":" SHOP"`: "",
		`"project":"Web"`:   "project Web is not available; use one of: App (1002), Shop (1001)",
		`"archived":false`:  "name the project: App (1002), Shop (1001)",
	} {
		log.Take()
		got := desk.Call("optimizely_search", `{"query":"banner",`+given+`}`)
		if (want == "") == got.Error || want != "" && (got.Text != want || len(log.Take()) > 0) {
			t.Errorf("%s gives %s", given, got.Text)
		}
	}
	desk, _ = use(t, fakehost.Answers{v2 + "projects": `[{"id":1001,"name":"Shop","status":"active","is_flags_enabled":true}]`})
	if got := desk.Call("optimizely_search", `{"query":"banner"}`); got.Error {
		t.Errorf("the only project has to be named: %s", got.Text)
	}
	desk, _ = use(t, fakehost.Answers{v2 + "projects": `[{"id":1001,"name":"Shop","status":"active","is_flags_enabled":true},{"id":1002,"name":"shop","status":"active","is_flags_enabled":true}]`})
	if got := desk.Call("optimizely_search", `{"query":"banner","project":"shop"}`); got.Text != "project shop names more than one project; use its ID: Shop (1001), shop (1002)" {
		t.Errorf("a shared name gives %s", got.Text)
	}
}

func TestFlagsAreSearched(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-6", "OPT-7", "OPT-14", "OPT-15")
	desk, log := use(t, nil)
	desk.Check()
	log.Take()
	got := desk.Call("optimizely_search", `{"query":" banner ","project":"Shop"}`).Text
	want := `{"project":"Shop","projectId":"1001","query":"banner","archivedFlags":false,"flagsMatched":2,"flags":[` +
		`{"key":"shop_banner","name":"Banner","archived":false,"runningExperiment":true,"environments":[{"environment":"production","enabled":true,"status":"running","rules":[{"key":"banner_test","type":"a/b","status":"running","enabled":true,"percentIncluded":50,"primaryMetric":"Clicks","daysRunning":3}]},{"environment":"development","enabled":false,"status":"draft","rules":[]}]},` +
		`{"key":"shop_banner_old","name":"Old banner","archived":false,"runningExperiment":false,"environments":[{"environment":"production","enabled":false,"status":"paused","rules":[]}]}]}`
	if got != want {
		t.Errorf("a search gives %s", got)
	}
	if q := fmt.Sprint(log.Take()[0].Query); q != "map[per_page:[100] query:[banner]]" {
		t.Errorf("it asks %s", q)
	}
	var many []string
	for i := range 100 {
		many = append(many, fmt.Sprintf(`{"key":"flag_%d","name":%q}`, i, strings.Repeat("n", 900)))
	}
	for input, c := range map[string]struct {
		answer string
		says   []string
	}{
		`{"query":"x","project":"1001"}`:                 {`{"total_count":0,"items":[]}`, []string{"Search again with archived: true"}},
		`{"query":"x","project":"1001","archived":true}`: {`{"total_count":0,"items":[]}`, []string{"No archived flag matches either"}},
		`{"query":"y","project":"1001"}`:                 {`{"total_count":240,"items":[{"key":"one"}]}`, []string{`"partial":"1 of 240 matching flags shown; narrow the query.`}},
		`{"query":"z","project":"1001"}`:                 {`{"total_count":100,"items":[` + strings.Join(many, ",") + `]}`, []string{` of 100 matching flags shown;`, `"truncated":"the answer was shortened to fit; ask a narrower question"`, "flag_40"}},
	} {
		desk, log := use(t, fakehost.Answers{flags + "1001/flags": c.answer})
		desk.Check()
		log.Take()
		got := desk.Call("optimizely_search", input).Text
		for _, words := range c.says {
			if !strings.Contains(got, words) || !json.Valid([]byte(got)) {
				t.Errorf("%s does not say %q: %.300s", input, words, got)
			}
		}
		if asked := log.Take()[0].Query["archived"]; slices.Equal(asked, []string{"true"}) != strings.Contains(input, "archived") {
			t.Errorf("%s asks for archived flags: %v", input, asked)
		}
	}
}

func TestAFlagIsRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-8", "OPT-12", "OPT-14")
	desk, _ := use(t, nil)
	got := desk.Call("optimizely_flag", `{"flagKey":"shop_banner","project":"Shop"}`).Text
	want := `{"project":"Shop","projectId":"1001","flag":{"key":"shop_banner","name":"Banner","description":"The shop banner","archived":false,"owner":"owner@example.com","created":"2026-10-01T00:00:00Z","updated":"2026-11-02T00:00:00Z","variables":[{"key":"banner_text","type":"string","default":"Hello"}]},` +
		`"otherEnvironments":[{"environment":"development","enabled":false,"status":"paused","rules":["banner_dev (a/b, paused)"]},{"environment":"testing","enabled":false,"status":"paused","rules":[]}],` +
		`"environment":{"key":"production","enabled":true,"status":"running","defaultVariation":"off","updated":"2026-11-02T00:00:00Z","rules":[` +
		`{"position":1,"key":"banner_test","name":"Banner test","type":"a/b","status":"running","enabled":true,"audience":"Testers in DE","audiences":[{"id":"301","name":"Testers in DE","conditions":"(x-storefront exact \"de\" AND NOT (user_id exact <hidden>) AND (plan exists OR age gt 30))"}],"percentIncluded":50,"variations":[{"key":"a","percent":66.67},{"key":"b","percent":33.33}],"metrics":["Clicks","event 12"],"hypothesis":"More clicks","created":"2026-11-01T00:00:00Z","updated":"2026-11-02T00:00:00Z","resultsUrl":"https://app.optimizely.com/r/7001","allowListedUsers":1},` +
		`{"position":2,"key":"banner_rollout","name":"Rollout","type":"targeted_delivery","status":"running","enabled":true,"audience":"Staff","audiences":[{"id":"302","name":"Staff","conditions":"(email substring <hidden> OR ip exact <hidden> OR clientIp exact <hidden> OR zip exact \"10115\")"}],"percentIncluded":100,"variations":[{"key":"a","percent":100}],"allowListedUsers":0}]},` +
		`"variations":[{"key":"a","name":"A","enabled":true,"archived":false,"variables":{"banner_text":"Hi","size":"7"}},{"key":"off","name":"Off","enabled":false,"archived":false,"variables":{}}]}`
	if got != want {
		t.Errorf("the flag is %s", got)
	}
	if strings.Contains(got, user) || strings.Contains(got, email) {
		t.Error("it names a person")
	}
	for input, says := range map[string]string{
		`{"flagKey":"other","project":"Shop"}`:                               `"found":false,"note":"No flag with this exact key, active or archived. Use optimizely_search to find similar keys."`,
		`{"flagKey":"shop_banner","project":"Shop","environment":"staging"}`: `"note":"environment staging does not exist; environments: production, development, testing"`,
	} {
		if got := desk.Call("optimizely_flag", input); got.Error || !strings.Contains(got.Text, says) {
			t.Errorf("%s gives %s", input, got.Text)
		}
	}
	var many []string
	more := fakehost.Answers{}
	for i := range 9 {
		many = append(many, fmt.Sprintf(`{"audience_id":%d}`, 400+i))
		more[fmt.Sprintf("%saudiences/%d", v2, 400+i)] = fmt.Sprintf(`{"name":"A%d","conditions":"[]"}`, i)
	}
	more[banner+"/environments/production/ruleset"] = `{"rules":{"r":{"type":"a/b","audience_conditions":["and",` + strings.Join(many, ",") + `,"$everyone"]}}}`
	desk, _ = use(t, more)
	got = desk.Call("optimizely_flag", `{"flagKey":"shop_banner","project":"Shop"}`).Text
	if !strings.Contains(got, `"audience":"(A0 AND A1 AND A2 AND A3 AND A4 AND A5 AND A6 AND audience 407 AND audience 408 AND audience $everyone)"`) || strings.Count(got, "not read (too many audiences)") != 2 {
		t.Errorf("nine audiences give %s", got)
	}
}

func TestResultsAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-9")
	desk, _ := use(t, nil)
	got := desk.Call("optimizely_results", `{"flagKey":"shop_banner","project":"Shop"}`).Text
	want := `{"project":"Shop","projectId":"1001","flag":"shop_banner","environment":"production","rule":"banner_test","ruleStatus":"running","resultsUrl":"https://app.optimizely.com/r/7001","start":"2026-11-01T00:00:00Z","lastCalculated":"2026-11-03T00:00:00Z","isStale":false,"confidenceThreshold":0.9,` +
		`"reach":{"total":200,"variations":[{"name":"a","count":100,"share":0.5}]},"metrics":[{"name":"Clicks","primary":true,"aggregator":"unique","scope":"visitor","winningDirection":"increasing","variations":[{"name":"a","baseline":true,"samples":100,"value":10,"rate":0.1},` +
		`{"name":"b","baseline":false,"samples":100,"value":12,"lift":{"value":0.2,"confidenceInterval":[0.1,null],"significance":0.95,"isSignificant":true,"status":"better","visitorsRemaining":0}}]}]}`
	if got != want {
		t.Errorf("the results are %s", got)
	}
	two := `{"rules":{"a":{"type":"a/b","layer_experiment_id":1},"b":{"type":"multi_armed_bandit","layer_experiment_id":2},"c":{"type":"targeted_delivery","layer_experiment_id":3}}}`
	desk, _ = use(t, fakehost.Answers{banner + "/environments/production/ruleset": two, v2 + "experiments/2/results": `{}`})
	for input, says := range map[string]string{
		`{"flagKey":"shop_banner","project":"Shop"}`:                               "name the rule: a, b",
		`{"flagKey":"shop_banner","project":"Shop","ruleKey":"c"}`:                 "c is not an experiment rule of shop_banner in production; experiment rules: a, b",
		`{"flagKey":"shop_banner","project":"Shop","environment":"development"}`:   "shop_banner has no experiment rule in development",
		`{"flagKey":"missing","project":"Shop"}`:                                   "there is no flag missing with an environment production in the project Shop; optimizely_search finds similar keys",
		`{"flagKey":"shop_banner","project":"Shop","ruleKey":"b"}`:                 `{"project":"Shop","projectId":"1001","flag":"shop_banner","environment":"production","rule":"b",`,
		`{"flagKey":"shop_banner/variations","project":"Shop","ruleKey":"banner"}`: "The call was not made: input.flagKey does not match",
	} {
		if got := desk.Call("optimizely_results", input); !strings.HasPrefix(got.Text, says) {
			t.Errorf("%s gives %s", input, got.Text)
		}
	}
}

const oneChange = `{"time":"2026-11-02T00:00:00Z","environment":"production","entity":"ruleset","summary":"Updated ruleset","source":"ui","author":"editor@example.com","changes":[{"property":"enabled","before":false,"after":true},{"property":"percentage_included","before":0,"after":25},{"property":"traffic_allocation","before":"[]","after":"(changed)"},` +
	`{"property":"rule banner_test","before":{"enabled":false,"archived":null,"percentIncluded":0,"variations":{"a":50}},"after":{"enabled":true,"archived":null,"percentIncluded":50,"variations":{"a":50}}}],"otherChanges":["rule quiet (audiences, allow list or other details)","audience_conditions"]`

func TestChangesAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPT-10", "OPT-11", "OPT-13", "OPT-14")
	desk, log := use(t, nil)
	desk.Check()
	log.Take()
	got := desk.Call("optimizely_changes", `{"flagKey":"shop_banner","project":"Shop"}`).Text
	want := `{"project":"Shop","projectId":"1001","flag":"shop_banner","environments":["production","development"],"note":"Every change, newest first. Audience, allow-list and variable values are not shown.","changes":[` + oneChange + `}]}`
	if got != want {
		t.Errorf("the changes of a flag are %s", got)
	}
	seen := log.Take()
	if q := fmt.Sprint(seen[len(seen)-1].Query); q != "map[entity:[flag:501 ruleset:9001 ruleset:9002] per_page:[25] project_id:[1001]]" {
		t.Errorf("it asks %s", q)
	}
	got = desk.Call("optimizely_changes", `{"project":"Shop","since":"2026-11-01T02:00+02:00","until":"2026-11-03T00:00:00.5Z"}`).Text
	want = `{"project":"Shop","projectId":"1001","since":"2026-11-01T00:00:00Z","until":"2026-11-03T00:00:00Z","note":"Every change, newest first. Audience, allow-list and variable values are not shown.","changes":[` + oneChange + `,"flag":"shop_banner","name":"banner rules"}]}`
	if got != want {
		t.Errorf("the changes of a project are %s", got)
	}
	if q := fmt.Sprint(log.Take()[0].Query); q != "map[end_time:[2026-11-03T00:00:00Z] per_page:[25] project_id:[1001] start_time:[2026-11-01T00:00:00Z]]" {
		t.Errorf("it asks %s", q)
	}
	for input, says := range map[string]string{
		`{"project":"Shop"}`:                                        "name a flagKey, or since for the project's changes",
		`{"project":"Shop","since":"yesterday"}`:                    "since must be an RFC 3339 timestamp",
		`{"project":"Shop","since":"2026-02-30T00:00:00Z"}`:         "since must be an RFC 3339 timestamp",
		`{"since":"2026-11-02T00:00Z","until":"2026-11-01T00:00Z"}`: "since must not be later than until",
		`{"project":"Shop","flagKey":"missing"}`:                    "there is no flag with the key missing in the project Shop; optimizely_search finds similar keys",
	} {
		if got := desk.Call("optimizely_changes", input); !got.Error || got.Text != says {
			t.Errorf("%s gives %s", input, got.Text)
		}
	}
	four := fakehost.Answers{flags + "1001/environments": `{"items":[{"key":"production"},{"key":"development"},{"key":"qa"},{"key":"staging"}]}`,
		banner: `{"id":501,"key":"shop_banner","environments":{"production":{},"development":{},"qa":{},"staging":{}}}`}
	for i, name := range []string{"production", "development", "qa", "staging"} {
		four[banner+"/environments/"+name+"/ruleset"] = fmt.Sprintf(`{"id":%d}`, i+1)
	}
	desk, log = use(t, four)
	got = desk.Call("optimizely_changes", `{"flagKey":"shop_banner","project":"Shop"}`).Text
	seen = log.Take()
	if q := fmt.Sprint(seen[len(seen)-1].Query["entity"]); q != "[flag:501 ruleset:1 ruleset:2 ruleset:3 ruleset:4]" || !strings.Contains(got, `"environments":["production","development","qa","staging"],"note"`) {
		t.Errorf("with four environments it asks for %s and answers %s", q, got)
	}
	full := "[" + strings.TrimSuffix(strings.Repeat(`{"created":"T","summary":"s"},`, 25), ",") + "]"
	desk, _ = use(t, fakehost.Answers{v2 + "changes": full})
	if got := desk.Call("optimizely_changes", `{"project":"Shop","since":"2026-11-01T00:00:00Z"}`).Text; !strings.Contains(got, `"note":"The newest 25 changes; there may be more: set until to the oldest time shown.`) {
		t.Errorf("25 changes give %s", got)
	}
}

func TestAnAnswerWithoutContentIsNoEmptyResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-7")
	const odd = `{"message":"try later"}`
	desk, log := use(t, fakehost.Answers{flags + "1001/flags": odd, banner: odd, v2 + "changes": `null`})
	desk.Check()
	log.Take()
	for name, input := range map[string]string{
		"optimizely_search":  `{"query":"x","project":"Shop"}`,
		"optimizely_flag":    `{"flagKey":"shop_banner","project":"Shop"}`,
		"optimizely_changes": `{"flagKey":"shop_banner","project":"Shop"}`,
	} {
		if got := desk.Call(name, input); !got.Error || !strings.HasPrefix(got.Text, "Optimizely gave an answer without ") || len(log.Take()) != 1 {
			t.Errorf("%s gives %s", name, got.Text)
		}
	}
	if got := desk.Call("optimizely_changes", `{"project":"Shop","since":"2026-11-01T00:00:00Z"}`); got.Text != "Optimizely gave an answer without content, so nothing is known" {
		t.Errorf("no history gives %s", got.Text)
	}
	desk, _ = use(t, fakehost.Answers{v2 + "projects": `null`})
	if err := desk.Box.Check(t.Context(), desk.Connection); err == nil {
		t.Error("no list of projects counts as an answer")
	}
}
