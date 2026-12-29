package optimizely

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	"lumi/internal/rest"
	"lumi/internal/tool"
)

type lift struct {
	Value              scalar   `json:"value"`
	ConfidenceInterval []scalar `json:"confidenceInterval"`
	Significance       scalar   `json:"significance"`
	IsSignificant      scalar   `json:"isSignificant"`
	Status             scalar   `json:"status"`
	VisitorsRemaining  scalar   `json:"visitorsRemaining"`
}

type variationResult struct {
	Name     string `json:"name"`
	Baseline bool   `json:"baseline"`
	Samples  scalar `json:"samples,omitempty"`
	Value    scalar `json:"value,omitempty"`
	Rate     scalar `json:"rate,omitempty"`
	Lift     *lift  `json:"lift,omitempty"`
}

type metricResult struct {
	Name             string            `json:"name"`
	Primary          bool              `json:"primary"`
	Aggregator       string            `json:"aggregator,omitempty"`
	Scope            string            `json:"scope,omitempty"`
	Field            string            `json:"field,omitempty"`
	WinningDirection string            `json:"winningDirection,omitempty"`
	Variations       []variationResult `json:"variations"`
}

type reached struct {
	Name  string `json:"name"`
	Count scalar `json:"count"`
	Share scalar `json:"share"`
}

type reach struct {
	Total      scalar    `json:"total"`
	Variations []reached `json:"variations"`
}

type calculated struct {
	Start      string `json:"start_time"`
	End        string `json:"end_time"`
	Calculated string `json:"last_calculated_time"`
	Stale      scalar `json:"is_stale"`
	Threshold  scalar `json:"confidence_threshold"`
	Reach      struct {
		Total      scalar `json:"total_count"`
		Variations map[string]struct {
			Name  string
			Count scalar
			Share scalar `json:"variation_reach"`
		}
	}
	Metrics []struct {
		Name, Aggregator, Scope, Field string
		WinningDirection               string `json:"winning_direction"`
		Results                        map[string]struct {
			Name                 string
			Baseline             bool `json:"is_baseline"`
			Samples, Value, Rate scalar
			Lift                 *struct {
				Value              scalar
				ConfidenceInterval []scalar `json:"confidence_interval"`
				Significance       scalar
				IsSignificant      scalar `json:"is_significant"`
				Status             scalar `json:"lift_status"`
				VisitorsRemaining  scalar `json:"visitors_remaining"`
			}
		}
	}
}

func (d desk) results(ctx context.Context, _ tool.Request, in struct{ FlagKey, Project, Environment, RuleKey string }) (tool.Result, error) {
	environment := cmp.Or(in.Environment, "production")
	p, err := d.project(ctx, in.Project)
	if err != nil {
		return tool.Result{}, err
	}
	rules, err := d.ruleset(ctx, p, in.FlagKey, environment)
	if err != nil {
		return tool.Result{}, err
	}
	key, err := rules.experiment(in.FlagKey, environment, in.RuleKey)
	if err != nil {
		return tool.Result{}, err
	}
	chosen := rules.Rules[key]
	var got calculated
	if err := d.Get(ctx, rest.Path("/v2/experiments/%s/results", chosen.Experiment.text()), nil, &got); err != nil {
		return tool.Result{}, err
	}
	metrics := got.metrics()
	return tool.FitLists(func(note string, keep func(int) int) any {
		return struct {
			where
			Flag           string         `json:"flag"`
			Environment    string         `json:"environment"`
			Rule           string         `json:"rule"`
			RuleStatus     string         `json:"ruleStatus"`
			ResultsURL     string         `json:"resultsUrl,omitempty"`
			Start          string         `json:"start,omitempty"`
			End            string         `json:"end,omitempty"`
			LastCalculated string         `json:"lastCalculated,omitempty"`
			IsStale        scalar         `json:"isStale"`
			Threshold      scalar         `json:"confidenceThreshold,omitempty"`
			Reach          reach          `json:"reach"`
			Truncated      string         `json:"truncated,omitempty"`
			Metrics        []metricResult `json:"metrics"`
		}{p.where(), in.FlagKey, environment, key, chosen.Status, chosen.ResultsURL, got.Start, got.End, got.Calculated, got.Stale, got.Threshold, got.reach(), note, metrics[:keep(len(metrics))]}
	})
}

func (r ruleset) experiment(flag, environment, given string) (string, error) {
	var experiments []string
	for _, key := range r.order() {
		if one := r.Rules[key]; len(one.Experiment) > 0 && one.Type != delivery {
			experiments = append(experiments, key)
		}
	}
	names := cmp.Or(strings.Join(experiments, ", "), "none")
	switch {
	case given != "" && slices.Contains(experiments, given):
		return given, nil
	case given != "":
		return "", fmt.Errorf("%s is not an experiment rule of %s in %s; experiment rules: %s", given, flag, environment, names)
	case len(experiments) == 0:
		return "", fmt.Errorf("%s has no experiment rule in %s", flag, environment)
	case len(experiments) > 1:
		return "", fmt.Errorf("name the rule: %s", names)
	}
	return experiments[0], nil
}

func (c calculated) reach() reach {
	out := reach{Total: c.Reach.Total, Variations: []reached{}}
	for _, id := range slices.Sorted(maps.Keys(c.Reach.Variations)) {
		v := c.Reach.Variations[id]
		out.Variations = append(out.Variations, reached{v.Name, v.Count, v.Share})
	}
	return out
}

func (c calculated) metrics() []metricResult {
	out := []metricResult{}
	for i, m := range c.Metrics {
		one := metricResult{m.Name, i == 0, m.Aggregator, m.Scope, m.Field, m.WinningDirection, []variationResult{}}
		for _, id := range slices.Sorted(maps.Keys(m.Results)) {
			v := m.Results[id]
			result := variationResult{Name: v.Name, Baseline: v.Baseline, Samples: v.Samples, Value: v.Value, Rate: v.Rate}
			if l := v.Lift; l != nil && len(l.Value)+len(l.Status) > 0 {
				result.Lift = &lift{l.Value, l.ConfidenceInterval, l.Significance, l.IsSignificant, l.Status, l.VisitorsRemaining}
			}
			one.Variations = append(one.Variations, result)
		}
		slices.SortStableFunc(one.Variations, func(a, b variationResult) int { return first(a.Baseline, b.Baseline) })
		out = append(out, one)
	}
	return out
}
