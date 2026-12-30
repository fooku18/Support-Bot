package ui

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"lumi/internal/db"
	"lumi/internal/settings"
)

type call struct {
	*visit
	Actor string
}

func (u *UI) api(pattern string, do func(*call) (any, error)) {
	u.calls = append(u.calls, pattern)
	u.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		u.called(w, r, func(c *call) error {
			body, err := do(c)
			if err != nil {
				return err
			}
			return c.json(body)
		})
	})
}

func (u *UI) called(w http.ResponseWriter, r *http.Request, do func(*call) error) {
	c := &call{visit: &visit{UI: u, Request: r, w: w}}
	err := c.enter()
	if err == nil {
		err = do(c)
	}
	if err != nil {
		c.fail(err)
	}
}

func (c *call) enter() error {
	refused := &refusal{http.StatusUnauthorized, "Send an API token as `Authorization: Bearer <token>`. Administrators create them under API tokens."}
	token, ok := strings.CutPrefix(c.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return refused
	}
	name, err := c.Accounts.TokenName(c.Context(), token)
	if errors.Is(err, db.ErrNotFound) {
		return refused
	}
	if err != nil {
		return err
	}
	c.Actor = "token:" + name
	return c.enterPlace()
}

func bad(text string) error { return &refusal{http.StatusBadRequest, text} }

func body[T any](c *call) (T, error) {
	var out T
	d := json.NewDecoder(c.Body)
	d.DisallowUnknownFields()
	err := d.Decode(&out)
	if err == nil {
		if _, more := d.Token(); more != io.EOF {
			err = errors.New("something follows the object")
		}
	}
	if err == nil {
		return out, nil
	}
	if _, large := errors.AsType[*http.MaxBytesError](err); large {
		return out, &refusal{http.StatusRequestEntityTooLarge, "The body is larger than 256 KiB."}
	}
	return out, bad("The body does not fit: " + strings.TrimPrefix(err.Error(), "json: ") + ".")
}

type maybe struct {
	Set   bool
	Value string
}

func (m *maybe) UnmarshalJSON(raw []byte) error {
	m.Set = true
	return json.Unmarshal(raw, &m.Value)
}

func (u *UI) addAPI() {
	const team = "/api/installations/{team}"
	const channel = team + "/channels/{channel}"
	u.mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		c := &call{visit: &visit{UI: u, Request: r, w: w}}
		err := c.enter()
		if err == nil {
			err = &refusal{http.StatusNotFound, "The API has nothing at this address for this method."}
		}
		c.fail(err)
	})
	u.api("GET /api/installations", u.apiWorkspaces)
	u.api("POST /api/installations/authorize", u.apiAuthorize)
	u.api("PATCH "+team, u.apiChangeWorkspace)
	u.api("DELETE "+team, u.apiRemoveWorkspace)
	u.api("GET "+team+"/channels", u.apiChannels)
	u.api("PUT "+channel, u.apiTurnChannel)
	u.api("GET "+team+"/cross-post", u.apiCrossPost)
	u.api("PUT "+team+"/cross-post", u.apiSetCrossPost)
	u.api("GET "+team+"/tools", u.apiConnections)
	u.api("POST "+team+"/tools", u.apiSaveConnection)
	u.api("PUT "+team+"/tools/{id}", u.apiSaveConnection)
	u.api("DELETE "+team+"/tools/{id}", u.apiDeleteConnection)
	u.api("GET "+team+"/model", u.apiModel)
	u.api("PUT "+team+"/model", u.apiSaveModel)
	u.api("GET "+team+"/prompt", u.apiPrompt)
	u.api("PUT "+team+"/prompt", u.apiSavePrompt)
	u.api("GET "+channel+"/tools", u.apiChannel)
	u.api("PUT "+channel+"/tools/{kind}", u.apiAssign)
	u.api("DELETE "+channel+"/tools/{kind}", u.apiUnassign)
	u.api("PUT "+channel+"/model", u.apiSaveChannelModel)
	u.api("PUT "+channel+"/prompt", u.apiSaveChannelPrompt)
	u.api("PUT "+channel+"/replies", u.apiSaveReplies)
	u.api("GET /api/audit", u.apiAudit)
}

func (u *UI) apiWorkspaces(c *call) (any, error) {
	all, err := u.Settings.Workspaces(c.Context())
	if err != nil {
		return nil, err
	}
	out := make([]workspaceView, 0, len(all))
	for _, w := range all {
		one, err := u.viewWorkspace(c, w)
		if err != nil {
			return nil, err
		}
		out = append(out, one)
	}
	return map[string]any{"installations": out}, nil
}

func (u *UI) apiAuthorize(c *call) (any, error) {
	link, err := u.installLink(c.visit)
	return map[string]any{"url": link}, err
}

func (u *UI) apiChangeWorkspace(c *call) (any, error) {
	in, err := body[struct {
		TrustedBotSenders *[]botView `json:"trustedBotSenders"`
	}](c)
	if err != nil {
		return nil, err
	}
	if in.TrustedBotSenders != nil {
		bots := make([]settings.TrustedBot, 0, len(*in.TrustedBotSenders))
		for _, b := range *in.TrustedBotSenders {
			bots = append(bots, settings.TrustedBot{BotID: b.BotID, Everywhere: b.AllChannels, Channels: b.ChannelIDs})
		}
		if _, err := u.Settings.SaveTrustedBots(c.Context(), c.Actor, c.Workspace.TeamID, bots); err != nil {
			return nil, err
		}
	}
	view, err := u.viewWorkspace(c, c.Workspace)
	return map[string]any{"installation": view}, err
}

func (u *UI) apiRemoveWorkspace(c *call) (any, error) {
	u.directory.forget(c.Workspace.TeamID)
	return map[string]any{}, u.Settings.RemoveWorkspace(c.Context(), c.Actor, c.Workspace.TeamID)
}

func (u *UI) apiChannels(c *call) (any, error) {
	team := c.Workspace.TeamID
	all, err := u.Settings.Channels(c.Context(), team)
	if err != nil {
		return nil, err
	}
	stored := make([]channelView, 0, len(all))
	for _, one := range all {
		stored = append(stored, viewChannel(one))
	}
	out := map[string]any{"channels": stored}
	if c.FormValue("live") != "1" {
		return out, nil
	}
	var list listing
	if c.FormValue("refresh") == "1" {
		list = u.directory.refresh(c.Context(), team)
	} else {
		list = u.directory.channels(c.Context(), team, nil)
	}
	if !list.Known() {
		return nil, &refusal{http.StatusBadGateway, "Slack did not list the channels (" + list.Problem + ")."}
	}
	live := make([]map[string]any, 0, len(list.Channels))
	for _, one := range list.Channels {
		live = append(live, map[string]any{"id": one.ID, "name": one.Name, "isPrivate": one.Private()})
	}
	out["slack"], out["slackFetchedAt"] = live, list.At.UnixMilli()
	if list.Problem != "" {
		out["slackError"] = list.Problem
	}
	return out, nil
}

func (u *UI) apiTurnChannel(c *call) (any, error) {
	in, err := body[struct{ Enabled *bool }](c)
	if err == nil && in.Enabled == nil {
		err = bad("Set enabled to true or false.")
	}
	if err != nil {
		return nil, err
	}
	if c.isDirect() {
		err = u.turnDirect(c.visit, c.Actor, *in.Enabled)
	} else {
		err = u.turn(c.Context(), c.Actor, true, c.Workspace.TeamID, c.PathValue("channel"), *in.Enabled)
	}
	if err != nil {
		return nil, err
	}
	now, err := u.Settings.Channel(c.Context(), c.Workspace.TeamID, c.PathValue("channel"))
	return map[string]any{"channel": viewChannel(now)}, err
}

func (u *UI) apiCrossPost(c *call) (any, error) {
	return map[string]any{"crossPost": c.Workspace.CrossPost}, nil
}

func (u *UI) apiSetCrossPost(c *call) (any, error) {
	in, err := body[struct{ CrossPost *bool }](c)
	if err == nil && in.CrossPost == nil {
		err = bad("Set crossPost to true or false.")
	}
	if err != nil {
		return nil, err
	}
	_, err = u.Settings.SetCrossPost(c.Context(), c.Actor, c.Workspace.TeamID, *in.CrossPost)
	return map[string]any{"crossPost": *in.CrossPost}, err
}

func (u *UI) apiConnections(c *call) (any, error) {
	all, err := u.Settings.Connections(c.Context(), c.Workspace.TeamID)
	if err != nil {
		return nil, err
	}
	out := make([]connectionView, 0, len(all))
	for _, one := range all {
		out = append(out, u.viewConnection(one))
	}
	return map[string]any{"instances": out}, nil
}

func (u *UI) apiSaveConnection(c *call) (any, error) {
	in, err := body[struct {
		Kind, Label, Note, Status *string
		Settings                  map[string]any
		Credential                settings.Credential
	}](c)
	if err != nil {
		return nil, err
	}
	edit := settings.Edit{Label: in.Label, Note: in.Note, Settings: in.Settings, Credential: in.Credential}
	if in.Status != nil {
		on := *in.Status == "enabled"
		if !on && *in.Status != "disabled" {
			return nil, bad("status must be enabled or disabled.")
		}
		edit.Enabled = &on
	}
	var kind settings.Kind
	id := c.PathValue("id")
	if id == "" {
		known := false
		if in.Kind != nil {
			kind, known = u.kind(*in.Kind)
		}
		if !known {
			return nil, bad("kind must be one of " + strings.Join(u.kindNames(), ", ") + ".")
		}
		c.status = http.StatusCreated
	} else {
		if in.Kind != nil {
			return nil, bad("The kind of a connection cannot be changed.")
		}
		if _, kind, err = u.known(c.visit); err != nil {
			return nil, err
		}
	}
	saved, err := u.Settings.SaveConnection(c.Context(), c.Actor, c.Workspace.TeamID, id, kind, edit)
	if err != nil {
		return nil, err
	}
	if err := u.Toolbox.Check(c.Context(), saved); err != nil {
		c.Log.Warn("connection not checked", "connection", saved.ID, "kind", saved.Kind, "error", err)
	}
	saved, err = u.Settings.Connection(c.Context(), saved.TeamID, saved.ID)
	return map[string]any{"instance": u.viewConnection(saved)}, err
}

func (u *UI) kindNames() []string {
	var out []string
	for _, k := range u.Toolbox.Kinds {
		out = append(out, k.Name)
	}
	return out
}

func (u *UI) apiDeleteConnection(c *call) (any, error) {
	return map[string]any{}, u.Settings.DeleteConnection(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("id"))
}

func (u *UI) apiModel(c *call) (any, error) {
	return u.viewModel(c.Workspace.Defaults, nil), nil
}

func (u *UI) apiPrompt(c *call) (any, error) {
	return viewPrompt(c.Workspace.Instructions, nil), nil
}

type modelInput struct {
	Fingerprint                         string
	Key, Effort, CodingKey, PlanningKey maybe
}

func (in modelInput) into(d *settings.Defaults) {
	for to, given := range map[*string]maybe{&d.Model: in.Key, &d.Effort: in.Effort, &d.CodingModel: in.CodingKey, &d.PlanningModel: in.PlanningKey} {
		if given.Set {
			*to = given.Value
		}
	}
}

func modelBody(c *call) (modelInput, error) {
	in, err := body[modelInput](c)
	if err == nil && !in.Key.Set {
		err = bad("Set key to the key of a model, or to null for the default.")
	}
	return in, err
}

type promptInput struct {
	Fingerprint string
	Text        maybe
}

func (in promptInput) into(d *settings.Defaults) { d.Instructions = in.Text.Value }

func promptBody(c *call) (promptInput, error) {
	in, err := body[promptInput](c)
	if err == nil && !in.Text.Set {
		err = bad("Set text to the instructions, or to null for none.")
	}
	return in, err
}

func (u *UI) saveDefaultsOf(c *call, edit func(*settings.Defaults)) (settings.Defaults, error) {
	if _, err := u.Settings.SaveDefaults(c.Context(), c.Actor, c.Workspace.TeamID, edit); err != nil {
		return settings.Defaults{}, err
	}
	now, err := u.Settings.Workspace(c.Context(), c.Workspace.TeamID)
	return now.Defaults, err
}

func (u *UI) apiSaveModel(c *call) (any, error) {
	in, err := modelBody(c)
	if err != nil {
		return nil, err
	}
	now, err := u.saveDefaultsOf(c, in.into)
	return u.viewModel(now, nil), err
}

func (u *UI) apiSavePrompt(c *call) (any, error) {
	in, err := promptBody(c)
	if err != nil {
		return nil, err
	}
	now, err := u.saveDefaultsOf(c, in.into)
	return viewPrompt(now.Instructions, nil), err
}

func (u *UI) apiChannel(c *call) (any, error) { return u.viewChannelSettings(c) }

func (u *UI) saveChoicesOf(c *call, fingerprint string, edit func(*settings.Choices)) (channelSettingsView, error) {
	if _, err := u.Settings.SaveChoices(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("channel"), fingerprint, edit); err != nil {
		return channelSettingsView{}, err
	}
	return u.viewChannelSettings(c)
}

func (u *UI) apiSaveChannelModel(c *call) (any, error) {
	in, err := modelBody(c)
	if err != nil {
		return nil, err
	}
	return u.saveChoicesOf(c, in.Fingerprint, func(now *settings.Choices) { in.into(&now.Defaults) })
}

func (u *UI) apiSaveChannelPrompt(c *call) (any, error) {
	in, err := promptBody(c)
	if err != nil {
		return nil, err
	}
	now, err := u.saveChoicesOf(c, in.Fingerprint, func(now *settings.Choices) { in.into(&now.Defaults) })
	now.Prompt.Fingerprint = now.Fingerprint
	return now.Prompt, err
}

func (u *UI) apiSaveReplies(c *call) (any, error) {
	in, err := body[struct {
		Fingerprint             string
		AutoReplies, NewThreads *bool
	}](c)
	if err == nil && in.AutoReplies == nil && in.NewThreads == nil {
		err = bad("Set autoReplies or newThreads to true or false.")
	}
	if err != nil {
		return nil, err
	}
	return u.saveChoicesOf(c, in.Fingerprint, func(now *settings.Choices) {
		if in.AutoReplies != nil {
			now.AutoReplies = *in.AutoReplies
		}
		if in.NewThreads != nil {
			now.NewThreads = *in.NewThreads
		}
	})
}

func (u *UI) apiAssign(c *call) (any, error) {
	in, err := body[struct{ InstanceID string }](c)
	if err == nil && !pathValue.MatchString(in.InstanceID) {
		err = bad("Set instanceId to the ID of a connection.")
	}
	if err != nil {
		return nil, err
	}
	return u.assign(c, in.InstanceID)
}

func (u *UI) apiUnassign(c *call) (any, error) { return u.assign(c, "") }

func (u *UI) assign(c *call, id string) (any, error) {
	if _, err := u.Settings.Assign(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("channel"), map[string]string{c.PathValue("kind"): id}); err != nil {
		return nil, err
	}
	return u.apiChannel(c)
}

func (u *UI) apiAudit(c *call) (any, error) {
	most := 100
	if given := c.FormValue("limit"); given != "" {
		n, err := strconv.Atoi(given)
		if err != nil || n < 1 || n > 1000 {
			return nil, bad("limit must be a number from 1 to 1000.")
		}
		most = n
	}
	list, err := u.Settings.Changes(c.Context(), most)
	if err != nil {
		return nil, err
	}
	out := make([]changeView, 0, len(list))
	for _, one := range list {
		out = append(out, changeView{one.ID, one.At.UnixMilli(), one.Actor, one.Action, one.Target, one.Detail})
	}
	return map[string]any{"entries": out}, nil
}
