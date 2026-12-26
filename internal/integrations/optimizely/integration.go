package optimizely

import (
	"context"
	"net/http"

	"lumi/internal/rest"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const readOnly = " Read-only Optimizely Feature Experimentation API, live data. It cannot bucket a user ID (say which variation a given user gets)."

func Integration(web *http.Client) tool.Integration {
	var kept tool.Kept[*memory]
	open := func(c settings.Connection, credential settings.Credential) desk {
		api := &rest.Client{HTTP: web, Service: "Optimizely", Base: "https://api.optimizely.com", Auth: http.Header{"Authorization": {"Bearer " + credential["token"]}}}
		return desk{client{api}, kept.For(c, func() *memory { return &memory{} })}
	}
	return tool.Integration{
		Kind: settings.Kind{Name: "optimizely", Title: "Optimizely", About: "Reads Feature Experimentation flags, rules, results and change history.", Ask: "What experiments are running?",
			Fields: []settings.Field{{Name: "token", Label: "Personal access token", Secret: true}}},
		Tools: func(_ context.Context, c settings.Connection, credential settings.Credential) ([]tool.Tool, error) {
			d := open(c, credential)
			return d.tools(note(d.held())), nil
		},
		Probe: func(ctx context.Context, c settings.Connection, credential settings.Credential) error {
			return open(c, credential).probe(ctx)
		},
	}
}

type desk struct {
	client
	*memory
}

func (d desk) project(ctx context.Context, given string) (project, error) {
	projects, err := d.own(ctx)
	if err != nil {
		return project{}, err
	}
	return choose(projects, given)
}

func key(description string) schema.Schema {
	return schema.String(description).Like(`^[A-Za-z0-9_-]{1,64}$`)
}

func (d desk) tools(note string) []tool.Tool {
	project := schema.May("project", schema.String("Configured project name or ID; optional when only one project is configured").Between(0, 64))
	flag := schema.Need("flagKey", key("Exact flag key"))
	environment := schema.May("environment", key("Environment key, default production"))
	return []tool.Tool{
		tool.New(tool.Spec{
			Name:        "optimizely_search",
			Description: `Search the Optimizely flags of one configured project by text in the flag key, name or description (not rule keys, IDs or audience names; rule keys usually contain the flag key). Returns up to 100 flags with their status and rules per environment (running experiments first). "partial" means more flags matched: narrow the query, never conclude a key is missing from a partial answer. Set archived to search archived flags, which explains SDK errors like "Feature key X is not in datafile". An empty query lists the configured projects and their environments.` + readOnly + note,
			Input: schema.Object(
				schema.Need("query", schema.String("Text in the flag key, name or description; empty lists the projects").Between(0, 100)),
				project,
				schema.May("archived", schema.Bool("Search archived flags instead (default false)")),
			),
		}, d.search),
		tool.New(tool.Spec{
			Name:        "optimizely_flag",
			Description: `Read one Optimizely flag by its exact key: description, owner, variables with defaults, the other environments in one line each, and for one environment (default production) the rules in evaluation order with type, status, audiences and their conditions, traffic per variation in percent, variable values per variation, metrics, hypothesis, start and update times, the results page URL and the number of allow-listed users. A variation with the flag off serves the variable defaults.` + readOnly + note,
			Input:       schema.Object(flag, project, environment),
		}, d.flag),
		tool.New(tool.Spec{
			Name:        "optimizely_results",
			Description: `Read the results of an experiment rule of one Optimizely flag: per metric (primary first) and variation the samples, value, lift with confidence interval and significance as Optimizely last calculated them, and the reach. Name the flag and environment (default production); ruleKey is needed only when the flag has more than one experiment rule. A results page URL contains the project ID; find its flag with optimizely_search or optimizely_flag. Results are as fresh as Optimizely's last calculation (see isStale and lastCalculated).` + readOnly + note,
			Input:       schema.Object(flag, project, environment, schema.May("ruleKey", key("Experiment rule key; needed only when the flag has several experiment rules"))),
		}, d.results),
		tool.New(tool.Spec{
			Name:        "optimizely_changes",
			Description: `Read up to 25 Optimizely changes, newest first: time, environment, summary, source, author e-mail, and per changed property the before and after values where they are plain settings (enabled, status, traffic, variation percentages). With flagKey: the changes of that flag and its rulesets ("who changed X", "when was X turned on"). Without it, since (and optionally until, RFC 3339) lists every change in the project in that window, each naming its flag and rule: use it for "what changed in Optimizely before this alert" when no flag is known. 25 rows means there may be more: move until back to the oldest time shown.` + readOnly + note,
			Input: schema.Object(
				schema.May("flagKey", key("Exact flag key; omit to list the project by time")),
				project,
				schema.May("since", schema.String("RFC 3339 start of the window; required without flagKey").Between(0, 40)),
				schema.May("until", schema.String("RFC 3339 end of the window").Between(0, 40)),
			),
		}, d.changes),
	}
}
