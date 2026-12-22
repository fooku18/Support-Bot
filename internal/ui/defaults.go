package ui

import (
	"cmp"
	"net/http"
	"slices"
	"strings"

	"lumi/internal/llm"
	"lumi/internal/settings"
)

func (u *UI) addDefaults() {
	const defaults = "/workspaces/{team}/defaults"
	u.link(ofWorkspace, member, "Defaults", defaults, "model")
	u.on("GET "+defaults, member, u.defaults)
	u.on("POST "+defaults, admin, u.saveDefaults)
	u.on("POST "+defaults+"/trusted-bots", admin, u.trustBot)
	u.on("POST "+defaults+"/trusted-bots/{id}/delete", admin, u.distrustBot)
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
	Bots                []trustedBot
}

type trustedBot struct{ ID, Name, Where string }

func (u *UI) defaults(v *visit) error {
	bots, err := u.Settings.TrustedBots(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	stored := v.Workspace.Defaults
	data := defaultsPage{Fingerprint: stored.Fingerprint(), Stored: stored.Instructions, Draft: u.choices(v, settings.Choices{Defaults: stored}, settings.Defaults{}, "")}
	ids := make([]string, 0, len(bots))
	for _, b := range bots {
		ids = append(ids, b.BotID)
	}
	named := u.directory.botNames(v.Context(), v.Workspace.TeamID, ids)
	channels, err := u.channelNames(v, v.Workspace.TeamID)
	if err != nil {
		return err
	}
	for _, b := range bots {
		where := make([]string, 0, len(b.Channels))
		for _, id := range b.Channels {
			where = append(where, channels(id))
		}
		data.Bots = append(data.Bots, trustedBot{b.BotID, named[b.BotID], cmp.Or(strings.Join(where, ", "), "all channels")})
	}
	return v.show("defaults", page{Title: "Defaults", Sub: "What every channel of this workspace starts from.", Data: data})
}

func (u *UI) channelNames(v *visit, team string) (func(id string) string, error) {
	stored, err := u.Settings.Channels(v.Context(), team)
	if err != nil {
		return nil, err
	}
	names := map[string]string{}
	for _, c := range stored {
		names[c.ChannelID] = c.Name
	}
	for _, c := range u.directory.known(team).Channels {
		names[c.ID] = c.Name
	}
	return func(id string) string {
		if names[id] == "" {
			return id
		}
		return "#" + names[id]
	}, nil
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

func (u *UI) trustBot(v *visit) error {
	bot := settings.TrustedBot{BotID: strings.TrimSpace(v.PostFormValue("bot")), Everywhere: v.PostFormValue("everywhere") == "true"}
	bot.Channels = strings.FieldsFunc(v.PostFormValue("channels"), func(r rune) bool { return strings.ContainsRune(", \t\r\n", r) })
	_, err := u.Settings.EditTrustedBots(v.Context(), v.Actor(), v.Workspace.TeamID, func(now []settings.TrustedBot) []settings.TrustedBot { return append(now, bot) })
	if err != nil {
		return v.again(err, u.defaults)
	}
	return v.done(v.base()+"/defaults", "Trusted bot added.")
}

func (u *UI) distrustBot(v *visit) error {
	_, err := u.Settings.EditTrustedBots(v.Context(), v.Actor(), v.Workspace.TeamID, func(now []settings.TrustedBot) []settings.TrustedBot {
		return slices.DeleteFunc(now, func(b settings.TrustedBot) bool { return b.BotID == v.PathValue("id") })
	})
	if err != nil {
		return err
	}
	return v.done(v.base()+"/defaults", "Trusted bot removed.")
}

func (u *UI) setCrossPost(v *visit) error {
	on := v.PostFormValue("on") == "true"
	if _, err := u.Settings.SetCrossPost(v.Context(), v.Actor(), v.Workspace.TeamID, on); err != nil {
		return err
	}
	return v.done(v.base()+"/defaults", map[bool]string{true: "Cross-posting turned on.", false: "Cross-posting turned off."}[on])
}
