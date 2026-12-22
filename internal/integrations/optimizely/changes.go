package optimizely

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"lumi/internal/rest"
	"lumi/internal/tool"
)

const (
	mostChanges         = 25
	environmentsWatched = 3
	longestChange       = 200
)

var (
	settingsShown = []string{"enabled", "status", "archived", "traffic_allocation", "default_variation_key", "default_variation_name", "rule_priorities", "name", "key", "type", "distribution_mode"}
	noise         = regexp.MustCompile(`(^|_)(url|urn|id|revision|time)$|^(created|updated|last_modified)|^rule_priorities\.\d+$`)
	flagOf        = regexp.MustCompile(`/projects/[0-9]+/flags/([A-Za-z0-9_-]{1,64})(?:/|$)`)
)

type change struct {
	Created     string
	Environment struct{ Key string }
	Entity      struct {
		Type, Name string
		URL        string `json:"api_url"`
	}
	Summary, Source string
	User            struct {
		Email       string
		DisplayName string `json:"display_name"`
	}
	Changes []struct {
		Property      string
		Before, After any
	}
}

type changedValue struct {
	Property string `json:"property"`
	Before   any    `json:"before"`
	After    any    `json:"after"`
}

type readChange struct {
	Time        string         `json:"time"`
	Environment string         `json:"environment,omitempty"`
	Entity      string         `json:"entity"`
	Summary     string         `json:"summary,omitempty"`
	Source      string         `json:"source,omitempty"`
	Author      string         `json:"author,omitempty"`
	Changes     []changedValue `json:"changes"`
	Other       []string       `json:"otherChanges,omitempty"`
	Flag        string         `json:"flag,omitempty"`
	Name        string         `json:"name,omitempty"`
}

type history struct {
	where
	Flag         string       `json:"flag,omitempty"`
	Since        string       `json:"since,omitempty"`
	Until        string       `json:"until,omitempty"`
	Environments []string     `json:"environments,omitempty"`
	NotRead      []string     `json:"rulesetChangesNotRead,omitempty"`
	Note         string       `json:"note"`
	Truncated    string       `json:"truncated,omitempty"`
	Changes      []readChange `json:"changes"`
}

func moment(name, given string) (string, error) {
	if given == "" {
		return "", nil
	}
	at, err := time.Parse(time.RFC3339, given)
	if err != nil {
		at, err = time.Parse("2006-01-02T15:04Z07:00", given)
	}
	if err != nil {
		return "", fmt.Errorf("%s must be an RFC 3339 timestamp", name)
	}
	return at.UTC().Format(time.RFC3339), nil
}

func (d desk) changes(ctx context.Context, _ tool.Request, in struct{ FlagKey, Project, Since, Until string }) (tool.Result, error) {
	since, err := moment("since", in.Since)
	if err != nil {
		return tool.Result{}, err
	}
	until, err := moment("until", in.Until)
	if err != nil {
		return tool.Result{}, err
	}
	if in.FlagKey == "" && since == "" {
		return tool.Result{}, errors.New("name a flagKey, or since for the project's changes")
	}
	if since != "" && until != "" && since > until {
		return tool.Result{}, errors.New("since must not be later than until")
	}
	p, err := d.project(ctx, in.Project)
	if err != nil {
		return tool.Result{}, err
	}
	out := history{where: p.where(), Flag: in.FlagKey, Since: since, Until: until}
	query := url.Values{"project_id": {p.ID}, "per_page": {fmt.Sprint(mostChanges)}}
	if since != "" {
		query.Set("start_time", since)
	}
	if until != "" {
		query.Set("end_time", until)
	}
	if in.FlagKey != "" {
		if query["entity"], err = d.entities(ctx, p, &out); err != nil {
			return tool.Result{}, err
		}
	}
	var listed []change
	if err := d.Get(ctx, "/v2/changes", query, &listed); err != nil {
		return tool.Result{}, err
	}
	for _, c := range listed {
		one := c.read()
		if in.FlagKey == "" {
			if found := flagOf.FindStringSubmatch(c.Entity.URL); found != nil {
				one.Flag = found[1]
			}
			one.Name = short(c.Entity.Name, longestChange)
		}
		out.Changes = append(out.Changes, one)
	}
	return tool.FitLists(func(note string, keep func(int) int) any {
		less := out
		less.Changes = append([]readChange{}, out.Changes[:keep(len(out.Changes))]...)
		less.Truncated = note
		less.Note = "Every change, newest first."
		if len(listed) >= mostChanges || note != "" {
			less.Note = fmt.Sprintf("The newest %d changes; there may be more: set until to the oldest time shown.", len(less.Changes))
		}
		less.Note += " Audience, allow-list and variable values are not shown."
		return less
	})
}

func (d desk) entities(ctx context.Context, p project, out *history) ([]string, error) {
	var f flag
	err := d.Get(ctx, flagPath(p, out.Flag), nil, &f)
	if rest.Status(err) == http.StatusNotFound {
		return nil, fmt.Errorf("there is no flag with the key %s in the project %s; optimizely_search finds similar keys", out.Flag, p.Name)
	}
	if err != nil {
		return nil, err
	}
	entities := []string{"flag:" + f.ID.text()}
	for _, name := range productionFirst(f.Environments) {
		if !slices.Contains(p.Environments, name) {
			continue
		}
		if len(out.Environments) == environmentsWatched {
			out.NotRead = append(out.NotRead, name)
			continue
		}
		rules, err := d.ruleset(ctx, p, out.Flag, name)
		if err != nil {
			return nil, err
		}
		out.Environments = append(out.Environments, name)
		if len(rules.ID) > 0 {
			entities = append(entities, "ruleset:"+rules.ID.text())
		}
	}
	return entities, nil
}

func (c change) read() readChange {
	out := readChange{Time: c.Created, Environment: c.Environment.Key, Entity: c.Entity.Type, Summary: short(c.Summary, 300), Source: c.Source,
		Author: cmp.Or(c.User.Email, c.User.DisplayName), Changes: []changedValue{}}
	other := func(what string) {
		if !slices.Contains(out.Other, what) {
			out.Other = append(out.Other, what)
		}
	}
	for _, one := range c.Changes {
		switch {
		case one.Property == "rules":
			before, after := ruleSettings(one.Before), ruleSettings(one.After)
			keys := maps.Clone(before)
			maps.Copy(keys, after)
			for _, key := range slices.Sorted(maps.Keys(keys)) {
				if plain(before[key]) == plain(after[key]) {
					other("rule " + key + " (audiences, allow list or other details)")
				} else {
					out.Changes = append(out.Changes, changedValue{"rule " + key, before[key], after[key]})
				}
			}
		case one.Property == "percentage_included":
			out.Changes = append(out.Changes, changedValue{one.Property, share(one.Before), share(one.After)})
		case slices.Contains(settingsShown, one.Property):
			out.Changes = append(out.Changes, changedValue{one.Property, setting(one.Before), setting(one.After)})
		case one.Property != "" && !noise.MatchString(one.Property):
			other(one.Property)
		}
	}
	return out
}

func setting(v any) any {
	switch v := v.(type) {
	case nil, bool, float64:
		return v
	case string:
		return short(v, longestChange)
	case []any:
		if !slices.ContainsFunc(v, func(one any) bool { return strings.ContainsAny(plain(one), "{[") }) {
			return short(plain(v), longestChange)
		}
	}
	return "(changed)"
}

type ruleSetting struct {
	Enabled         any            `json:"enabled"`
	Archived        any            `json:"archived"`
	PercentIncluded any            `json:"percentIncluded"`
	Variations      map[string]any `json:"variations"`
}

func ruleSettings(v any) map[string]any {
	out := map[string]any{}
	rules, _ := v.(map[string]any)
	for key, raw := range rules {
		r, _ := raw.(map[string]any)
		one := ruleSetting{flagged(r["enabled"]), flagged(r["archived"]), share(r["percentage_included"]), map[string]any{}}
		variations, _ := r["variations"].(map[string]any)
		for name, raw := range variations {
			variation, _ := raw.(map[string]any)
			one.Variations[name] = share(variation["percentage_included"])
		}
		out[key] = one
	}
	return out
}

func flagged(v any) any {
	if b, ok := v.(bool); ok {
		return b
	}
	return nil
}

func share(v any) any {
	if basisPoints, ok := v.(float64); ok {
		return basisPoints / 100
	}
	return nil
}
