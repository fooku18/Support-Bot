package ui

import (
	"context"
	"net/http"
	"strings"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/settings"
)

func (u *UI) addDefaults() {
	const defaults = "/workspaces/{team}/defaults"
	u.link(ofWorkspace, member, "Defaults", defaults, "model")
	u.on("GET "+defaults, member, u.defaults)
	u.on("POST "+defaults, admin, u.saveDefaults)
	u.on("POST "+defaults+"/cross-post", admin, u.setCrossPost)
}

type choices struct {
	settings.Choices
	Models          []modelChoice
	Efforts         []string
	InheritedEffort string
}

type modelChoice struct {
	Name, Label, Help string
	Inherited, Chosen string
	Offered           []llm.Model
	Gone              bool
}

func (u *UI) choices(v *visit, stored settings.Choices, above settings.Defaults, whose string) choices {
	if v.status == http.StatusConflict {
		if edited := v.PostFormValue("instructions"); plain(edited) != plain(v.PostFormValue("was_instructions")) {
			stored.Instructions = edited
		}
	} else if v.Problem != "" && v.PostForm.Has("fingerprint") {
		v.readDefaults(&stored.Defaults)
		stored.AutoReplies, stored.NewThreads = v.PostFormValue("auto_replies") == "true", v.PostFormValue("new_threads") == "true"
	}
	model := func(name, label, help, chosen, inherited, otherwise string) modelChoice {
		if inherited != "" {
			otherwise = whose + u.modelName(inherited)
		}
		return modelChoice{name, label, help, otherwise, chosen, u.Models.All(), chosen != "" && !u.offers(chosen)}
	}
	out := choices{Choices: stored, Efforts: settings.Efforts, InheritedEffort: "Default of the provider"}
	if above.Effort != "" {
		out.InheritedEffort = whose + above.Effort
	}
	out.Models = []modelChoice{
		model("model", "Model", "Answers questions, investigates and diagnoses.", stored.Model, above.Model, "Default of the deployment: "+u.Models.Model("").Name()),
		model("planning_model", "Planning model", "Explores the code and proposes the plan for a requested code change.", stored.PlanningModel, above.PlanningModel, "The coding model, else the model above"),
		model("coding_model", "Coding model", "Carries out a confirmed plan.", stored.CodingModel, above.CodingModel, "The planning model, else the model above"),
	}
	return out
}

func plain(text string) string {
	return strings.TrimSpace(strings.ReplaceAll(text, "\r\n", "\n"))
}

func (u *UI) offers(model string) bool { return u.Models.Model(model).Key == model }

func (u *UI) modelName(key string) string {
	if u.offers(key) {
		return u.Models.Model(key).Name()
	}
	return key + " (no longer offered)"
}

func (v *visit) readDefaults(d *settings.Defaults) {
	for name, into := range map[string]*string{
		"instructions": &d.Instructions, "model": &d.Model, "planning_model": &d.PlanningModel, "coding_model": &d.CodingModel, "effort": &d.Effort,
	} {
		if v.PostForm.Has(name) {
			*into = v.PostForm.Get(name)
		}
	}
}

type defaultsPage struct {
	Fingerprint, Stored string
	Draft               choices
	PostsAnywhere       bool
}

func (u *UI) defaults(v *visit) error {
	stored := v.Workspace.Defaults
	data := defaultsPage{stored.Fingerprint(), stored.Instructions, u.choices(v, settings.Choices{Defaults: stored}, settings.Defaults{}, ""), u.withScopes(v).Allows(access.WritePublic)}
	return v.show("defaults", page{Title: "Defaults", Sub: "What every channel of this workspace starts from.", Data: data})
}

func (u *UI) withScopes(v *visit) settings.Workspace {
	ctx, cancel := context.WithTimeout(v.Context(), allNames)
	defer cancel()
	if slack, err := u.Guard.Slack(ctx, v.Workspace.TeamID); err == nil {
		slack.Identity(ctx)
	}
	workspace, err := u.Settings.Workspace(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return v.Workspace
	}
	return workspace
}

func (u *UI) saveDefaults(v *visit) error {
	overtaken := false
	saved, err := u.Settings.SaveDefaults(v.Context(), v.Actor(), v.Workspace.TeamID, func(d *settings.Defaults) {
		if overtaken = d.Fingerprint() != v.PostFormValue("fingerprint"); !overtaken {
			v.readDefaults(d)
		}
	})
	if overtaken && err == nil {
		err = &settings.Conflict{Text: "The defaults changed in the meantime. Look at them again before you save."}
	}
	if err != nil {
		if v.Workspace, _ = u.Settings.Workspace(v.Context(), v.Workspace.TeamID); v.Workspace.TeamID == "" {
			return err
		}
		return v.again(err, u.defaults)
	}
	return v.done(v.base()+"/defaults", savedOr(saved))
}

func (u *UI) setCrossPost(v *visit) error {
	on := v.PostFormValue("on") == "true"
	if _, err := u.Settings.SetCrossPost(v.Context(), v.Actor(), v.Workspace.TeamID, on); err != nil {
		return err
	}
	return v.done(v.base()+"/defaults", map[bool]string{true: "Cross-posting turned on.", false: "Cross-posting turned off."}[on])
}
