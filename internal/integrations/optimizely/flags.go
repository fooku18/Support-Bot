package optimizely

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"lumi/internal/rest"
	"lumi/internal/tool"
)

const (
	mostAudiences = 7
	longestText   = 1_000
	longestValue  = 2_000
	delivery      = "targeted_delivery"
)

type where struct {
	Project   string `json:"project"`
	ProjectID string `json:"projectId"`
}

func (p project) where() where { return where{p.Name, p.ID} }

type environment struct {
	Enabled bool
	Status  string
	Rules   []struct {
		Key, Type, Status string
		Enabled           bool
		Traffic           *percent `json:"traffic_allocation"`
		PrimaryMetric     scalar   `json:"primary_metric"`
		DaysRunning       scalar   `json:"days_running"`
	} `json:"rules_detail"`
}

type foundRule struct {
	Key             string   `json:"key"`
	Type            string   `json:"type"`
	Status          string   `json:"status"`
	Enabled         bool     `json:"enabled"`
	PercentIncluded *percent `json:"percentIncluded,omitempty"`
	PrimaryMetric   scalar   `json:"primaryMetric,omitempty"`
	DaysRunning     scalar   `json:"daysRunning,omitempty"`
}

type foundEnvironment struct {
	Environment string      `json:"environment"`
	Enabled     bool        `json:"enabled"`
	Status      string      `json:"status"`
	Rules       []foundRule `json:"rules"`
}

type foundFlag struct {
	Key               string             `json:"key"`
	Name              string             `json:"name"`
	Archived          bool               `json:"archived"`
	RunningExperiment bool               `json:"runningExperiment"`
	Environments      []foundEnvironment `json:"environments"`
}

func flagPath(p project, flag string) string {
	return rest.Path("/flags/v1/projects/%s/flags/%s", p.ID, flag)
}

func (d desk) search(ctx context.Context, _ tool.Request, in struct {
	Query, Project string
	Archived       bool
}) (tool.Result, error) {
	text := strings.TrimSpace(in.Query)
	if text == "" {
		projects, err := d.known(ctx)
		if err != nil {
			return tool.Result{}, err
		}
		return tool.JSON(map[string]any{"projects": projects})
	}
	p, err := d.project(ctx, in.Project)
	if err != nil {
		return tool.Result{}, err
	}
	query := url.Values{"per_page": {"100"}, "query": {text}}
	if in.Archived {
		query.Set("archived", "true")
	}
	var listed struct {
		TotalCount int `json:"total_count"`
		Items      []struct {
			Key, Name    string
			Archived     bool
			Environments map[string]environment
		}
	}
	if err := d.Get(ctx, rest.Path("/flags/v1/projects/%s/flags", p.ID), query, &listed); err != nil {
		return tool.Result{}, err
	}
	if listed.Items == nil {
		return tool.Result{}, d.Lacks("flags")
	}
	flags := []foundFlag{}
	for _, item := range listed.Items {
		f := foundFlag{Key: item.Key, Name: item.Name, Archived: item.Archived, Environments: []foundEnvironment{}}
		for _, name := range productionFirst(item.Environments) {
			e := item.Environments[name]
			one := foundEnvironment{Environment: name, Enabled: e.Enabled, Status: e.Status, Rules: []foundRule{}}
			for _, r := range e.Rules {
				one.Rules = append(one.Rules, foundRule{r.Key, r.Type, r.Status, r.Enabled, r.Traffic, r.PrimaryMetric, r.DaysRunning})
				f.RunningExperiment = f.RunningExperiment || r.Status == "running" && r.Type != delivery
			}
			f.Environments = append(f.Environments, one)
		}
		flags = append(flags, f)
	}
	slices.SortStableFunc(flags, func(a, b foundFlag) int { return first(a.RunningExperiment, b.RunningExperiment) })
	matched := max(listed.TotalCount, len(flags))
	hint := ""
	if len(flags) == 0 && in.Archived {
		hint = "No archived flag matches either: the key may have been deleted, or never existed in this project."
	} else if len(flags) == 0 {
		hint = `No active flag matches. Search again with archived: true; a key the SDK reports as "not in datafile" is usually archived.`
	}
	return tool.FitLists(func(note string, keep func(int) int) any {
		shown := flags[:keep(len(flags))]
		partial := ""
		if matched > len(shown) {
			partial = fmt.Sprintf("%d of %d matching flags shown; narrow the query. Absence from this page proves nothing.", len(shown), matched)
		}
		return struct {
			where
			Query     string      `json:"query"`
			Archived  bool        `json:"archivedFlags"`
			Matched   int         `json:"flagsMatched"`
			Partial   string      `json:"partial,omitempty"`
			Truncated string      `json:"truncated,omitempty"`
			Note      string      `json:"note,omitempty"`
			Flags     []foundFlag `json:"flags"`
		}{p.where(), text, in.Archived, matched, partial, note, hint, shown}
	})
}

type flag struct {
	ID                  scalar
	Key, Name           string
	Description         string
	Archived            bool
	Owner               string `json:"created_by_user_email"`
	Created             string `json:"created_time"`
	Updated             string `json:"updated_time"`
	VariableDefinitions map[string]struct {
		Key, Type string
		Default   scalar `json:"default_value"`
	} `json:"variable_definitions"`
	Environments map[string]environment
}

type rule struct {
	Key, Name, Type, Status string
	Enabled                 bool
	AudienceConditions      json.RawMessage `json:"audience_conditions"`
	AudienceIDs             []scalar        `json:"audience_ids"`
	Included                *percent        `json:"percentage_included"`
	Variations              map[string]struct {
		Key      string
		Included *percent `json:"percentage_included"`
	}
	AllowList map[string]any `json:"allow_list"`
	Metrics   []struct {
		Title string `json:"display_title"`
		Event scalar `json:"event_id"`
	}
	Hypothesis string
	Experiment scalar `json:"layer_experiment_id"`
	Created    string `json:"created_time"`
	Updated    string `json:"updated_time"`
	ResultsURL string `json:"fetch_results_ui_url"`
}

type ruleset struct {
	ID               scalar
	Enabled          *bool
	DefaultVariation string   `json:"default_variation_key"`
	Updated          string   `json:"updated_time"`
	Priorities       []string `json:"rule_priorities"`
	Rules            map[string]rule
}

func (r ruleset) order() []string {
	var out []string
	for _, key := range slices.Concat(r.Priorities, slices.Sorted(maps.Keys(r.Rules))) {
		if _, ok := r.Rules[key]; ok && !slices.Contains(out, key) {
			out = append(out, key)
		}
	}
	return out
}

func (d desk) load(ctx context.Context, p project, key string) (flag, error) {
	var out flag
	err := d.Get(ctx, flagPath(p, key), nil, &out)
	if err == nil && out.ID.text() == "" {
		err = d.Lacks("a flag")
	}
	return out, err
}

func (d desk) ruleset(ctx context.Context, p project, flag, environment string) (ruleset, error) {
	var out ruleset
	err := d.Get(ctx, flagPath(p, flag)+rest.Path("/environments/%s/ruleset", environment), nil, &out)
	if rest.Status(err) == http.StatusNotFound {
		return out, fmt.Errorf("there is no flag %s with an environment %s in the project %s; optimizely_search finds similar keys", flag, environment, p.Name)
	}
	return out, err
}

type readVariable struct {
	Key     string `json:"key"`
	Type    string `json:"type"`
	Default string `json:"default"`
}

type readFlag struct {
	Key         string         `json:"key"`
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Archived    bool           `json:"archived"`
	Owner       string         `json:"owner,omitempty"`
	Created     string         `json:"created"`
	Updated     string         `json:"updated"`
	Variables   []readVariable `json:"variables"`
}

type otherEnvironment struct {
	Environment string   `json:"environment"`
	Enabled     bool     `json:"enabled"`
	Status      string   `json:"status"`
	Rules       []string `json:"rules"`
}

type readAudience struct {
	ID         string `json:"id"`
	Name       string `json:"name,omitempty"`
	Conditions string `json:"conditions"`
}

type readTraffic struct {
	Key     string   `json:"key"`
	Percent *percent `json:"percent"`
}

type readRule struct {
	Position         int            `json:"position"`
	Key              string         `json:"key"`
	Name             string         `json:"name,omitempty"`
	Type             string         `json:"type"`
	Status           string         `json:"status"`
	Enabled          bool           `json:"enabled"`
	Audience         string         `json:"audience"`
	Audiences        []readAudience `json:"audiences,omitempty"`
	PercentIncluded  *percent       `json:"percentIncluded"`
	Variations       []readTraffic  `json:"variations"`
	Metrics          []string       `json:"metrics,omitempty"`
	Hypothesis       string         `json:"hypothesis,omitempty"`
	Created          string         `json:"created,omitempty"`
	Updated          string         `json:"updated,omitempty"`
	ResultsURL       string         `json:"resultsUrl,omitempty"`
	AllowListedUsers int            `json:"allowListedUsers"`
}

type readEnvironment struct {
	Key              string     `json:"key"`
	Enabled          bool       `json:"enabled"`
	Status           string     `json:"status"`
	DefaultVariation string     `json:"defaultVariation,omitempty"`
	Updated          string     `json:"updated,omitempty"`
	Rules            []readRule `json:"rules"`
}

type readVariation struct {
	Key       string            `json:"key"`
	Name      string            `json:"name"`
	Enabled   bool              `json:"enabled"`
	Archived  bool              `json:"archived"`
	Variables map[string]string `json:"variables"`
}

func (d desk) flag(ctx context.Context, _ tool.Request, in struct{ FlagKey, Project, Environment string }) (tool.Result, error) {
	name := cmp.Or(in.Environment, "production")
	p, err := d.project(ctx, in.Project)
	if err != nil {
		return tool.Result{}, err
	}
	missing := func(note string) (tool.Result, error) {
		return tool.JSON(struct {
			where
			Flag  string `json:"flag"`
			Found bool   `json:"found"`
			Note  string `json:"note"`
		}{p.where(), in.FlagKey, false, note})
	}
	f, err := d.load(ctx, p, in.FlagKey)
	if rest.Status(err) == http.StatusNotFound {
		return missing("No flag with this exact key, active or archived. Use optimizely_search to find similar keys.")
	}
	if err != nil {
		return tool.Result{}, err
	}
	here, ok := f.Environments[name]
	if !ok {
		return missing(fmt.Sprintf("environment %s does not exist; environments: %s", name, strings.Join(productionFirst(f.Environments), ", ")))
	}
	rules, err := d.ruleset(ctx, p, in.FlagKey, name)
	if err != nil {
		return tool.Result{}, err
	}
	variations, err := d.variations(ctx, p, in.FlagKey)
	if err != nil {
		return tool.Result{}, err
	}
	audiences, err := d.audiences(ctx, rules)
	if err != nil {
		return tool.Result{}, err
	}
	if rules.Enabled != nil {
		here.Enabled = *rules.Enabled
	}
	environment := readEnvironment{Key: name, Enabled: here.Enabled, Status: here.Status, DefaultVariation: rules.DefaultVariation, Updated: rules.Updated}
	for i, key := range rules.order() {
		environment.Rules = append(environment.Rules, rules.Rules[key].read(i+1, key, audiences))
	}
	others := f.others(name)
	return tool.FitLists(func(note string, keep func(int) int) any {
		variations := variations[:keep(len(variations))]
		environment := environment
		environment.Rules = append([]readRule{}, environment.Rules[:keep(len(environment.Rules))]...)
		return struct {
			where
			Truncated   string             `json:"truncated,omitempty"`
			Flag        readFlag           `json:"flag"`
			Others      []otherEnvironment `json:"otherEnvironments"`
			Environment readEnvironment    `json:"environment"`
			Variations  []readVariation    `json:"variations"`
		}{p.where(), note, f.read(), others[:keep(len(others))], environment, variations}
	})
}

func (f flag) read() readFlag {
	out := readFlag{f.Key, f.Name, short(f.Description, longestText), f.Archived, f.Owner, f.Created, f.Updated, []readVariable{}}
	for _, key := range slices.Sorted(maps.Keys(f.VariableDefinitions)) {
		v := f.VariableDefinitions[key]
		out.Variables = append(out.Variables, readVariable{cmp.Or(v.Key, key), v.Type, short(v.Default.text(), longestValue)})
	}
	return out
}

func (f flag) others(than string) []otherEnvironment {
	out := []otherEnvironment{}
	for _, name := range productionFirst(f.Environments) {
		if name == than {
			continue
		}
		e := f.Environments[name]
		one := otherEnvironment{name, e.Enabled, e.Status, []string{}}
		for _, r := range e.Rules {
			one.Rules = append(one.Rules, fmt.Sprintf("%s (%s, %s)", r.Key, r.Type, r.Status))
		}
		out = append(out, one)
	}
	return out
}

func (d desk) variations(ctx context.Context, p project, flag string) ([]readVariation, error) {
	var listed struct {
		Items []struct {
			Key, Name         string
			Enabled, Archived bool
			Variables         map[string]json.RawMessage
		}
	}
	err := d.Get(ctx, flagPath(p, flag)+"/variations", nil, &listed)
	out := []readVariation{}
	for _, v := range listed.Items {
		one := readVariation{v.Key, v.Name, v.Enabled, v.Archived, map[string]string{}}
		for name, raw := range v.Variables {
			var variable struct{ Value scalar }
			if json.Unmarshal(raw, &variable) != nil {
				variable.Value = scalar(raw)
			}
			one.Variables[name] = short(variable.Value.text(), longestValue)
		}
		out = append(out, one)
	}
	return out, err
}

func (d desk) audiences(ctx context.Context, rules ruleset) (map[string]readAudience, error) {
	out := map[string]readAudience{}
	for _, key := range rules.order() {
		for _, id := range rules.Rules[key].audienceIDs() {
			if _, known := out[id]; known || len(out) == mostAudiences {
				continue
			}
			var audience struct {
				Name       string
				Conditions json.RawMessage
			}
			if err := d.Get(ctx, rest.Path("/v2/audiences/%s", id), nil, &audience); err != nil {
				return nil, err
			}
			conditions := "unreadable conditions"
			switch tree := decoded(audience.Conditions).(type) {
			case []any, map[string]any:
				conditions = short(logic(tree, condition, 0), longestText)
			}
			out[id] = readAudience{id, cmp.Or(audience.Name, "audience "+id), conditions}
		}
	}
	return out, nil
}

func (r rule) read(position int, key string, audiences map[string]readAudience) readRule {
	names := map[string]string{}
	for id, a := range audiences {
		names[id] = a.Name
	}
	out := readRule{
		Position: position, Key: key, Name: r.Name, Type: r.Type, Status: r.Status, Enabled: r.Enabled, Audience: r.audience(names),
		PercentIncluded: r.Included, Variations: []readTraffic{}, Hypothesis: short(r.Hypothesis, longestText),
		Created: r.Created, Updated: r.Updated, ResultsURL: r.ResultsURL, AllowListedUsers: len(r.AllowList),
	}
	for _, id := range r.audienceIDs() {
		a, ok := audiences[id]
		if !ok {
			a = readAudience{ID: id, Conditions: "not read (too many audiences)"}
		}
		out.Audiences = append(out.Audiences, a)
	}
	for _, name := range slices.Sorted(maps.Keys(r.Variations)) {
		out.Variations = append(out.Variations, readTraffic{cmp.Or(r.Variations[name].Key, name), r.Variations[name].Included})
	}
	for _, m := range r.Metrics {
		out.Metrics = append(out.Metrics, cmp.Or(m.Title, "event "+m.Event.text()))
	}
	return out
}
