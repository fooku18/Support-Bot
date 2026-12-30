package ui

import (
	"net/http"
	"net/url"
	"strings"

	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

type SlackApp struct {
	ClientID, ClientSecret string
}

var scopes = []string{
	"app_mentions:read", "channels:history", "groups:history", "chat:write", "chat:write.public", "files:read", "files:write",
	"reactions:write", "users:read", "users:read.email", "channels:read", "groups:read", "im:history", "im:read", "assistant:write", "search:read.public",
}

const (
	authorize = "https://slack.com/oauth/v2/authorize"
	callback  = "/slack/oauth/callback"
)

func (u *UI) addInstallation() {
	u.on("POST /slack/install", admin, u.install)
	u.on("GET "+callback, anybody, u.installed)
}

func (p page) CanInstall() bool { return p.Admin() && p.SlackApp.ClientID != "" }

func (u *UI) installLink(v *visit) (string, error) {
	if u.SlackApp.ClientID == "" {
		return "", &refusal{http.StatusConflict, "Set SLACK_CLIENT_ID and SLACK_CLIENT_SECRET on the server to install the app from here."}
	}
	state, err := u.Accounts.NewInstallLink(v.Context())
	if err != nil {
		return "", err
	}
	return authorize + "?" + url.Values{"client_id": {u.SlackApp.ClientID}, "scope": {strings.Join(scopes, ",")}, "redirect_uri": {u.PublicURL + callback}, "state": {state}}.Encode(), nil
}

func (u *UI) install(v *visit) error {
	link, err := u.installLink(v)
	if err != nil {
		return err
	}
	return v.show("install", page{Title: "Add to Slack", Data: link})
}

func (u *UI) installed(v *visit) error {
	if err := v.identify(); err != nil {
		return err
	}
	known, err := u.Accounts.UseInstallLink(v.Context(), v.FormValue("state"))
	if err != nil {
		return err
	}
	if !known {
		return &refusal{http.StatusBadRequest, "This installation link has expired or was used before. An administrator creates a new one."}
	}
	code := v.FormValue("code")
	if code == "" {
		return &refusal{http.StatusBadRequest, "The installation was canceled in Slack. Nothing was changed."}
	}
	done, err := slackapi.Install(v.Context(), u.Slack, u.SlackApp.ClientID, u.SlackApp.ClientSecret, code, u.PublicURL+callback)
	if err != nil {
		return err
	}
	actor := "slack:" + done.TeamID + "/" + done.Installer
	if v.Session.Key != nil {
		actor = v.Actor()
	}
	workspace := settings.Workspace{TeamID: done.TeamID, Name: done.Name, BotUserID: done.UserID, BotID: done.BotID, Scopes: done.Scopes}
	if err := u.Settings.Pair(v.Context(), actor, workspace, done.Token); err != nil {
		return err
	}
	u.directory.forget(done.TeamID)
	text := "The app is installed in " + shown(workspace) + "."
	if v.Session.Key != nil {
		return v.done(workspaces, text)
	}
	return v.show("message", page{Title: "Installed", Data: text + " Invite it to a channel with /invite, and it answers there."})
}
