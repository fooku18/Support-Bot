package ui

import (
	"context"
	"errors"
	"net/http"

	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

func (v *visit) mustBeInChannel(channel, what string) error {
	_, err := v.slackSelf(channel, what)
	return err
}

func (v *visit) lockedOut(what string) (string, error) {
	return lockedBy(v.mustBeInChannel(v.PathValue("channel"), what))
}

func lockedBy(err error) (string, error) {
	if err == nil {
		return "", nil
	}
	status, reason := explain(err)
	if status == http.StatusInternalServerError {
		return "", err
	}
	return reason, nil
}

func (v *visit) mayChooseServers(channel string) error {
	self, err := v.slackSelf(channel, "MCP servers")
	if err != nil || v.Session.Admin {
		return err
	}
	if !self.FullMember(v.Workspace.TeamID) {
		return &refusal{http.StatusForbidden, "Only full members of the Slack workspace can add or remove MCP servers, not Slack guests."}
	}
	slack, err := v.Guard.Slack(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	info, err := slack.Channel(v.Context(), channel)
	if err == nil && info.Shared() {
		return &refusal{http.StatusForbidden, "Only administrators can add or remove MCP servers in a channel shared beyond the workspace."}
	}
	return err
}

func (v *visit) slackSelf(channel, what string) (self slackapi.User, err error) {
	if v.Session.Admin {
		return self, nil
	}
	refused := func(status int, reason string) error {
		return &refusal{status, "Only members of this channel can change its " + what + ". " + reason}
	}
	if !v.Session.Single {
		return self, refused(http.StatusForbidden, "Your account has a password and no e-mail address, so nobody can tell whether you are one. Sign in with single sign-on, or ask an administrator.")
	}
	slack, err := v.Guard.Slack(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return self, err
	}
	self, err = slack.UserByEmail(v.Context(), v.Session.Name)
	if slacktransport.Code(err) == "users_not_found" || err == nil && self.ID == "" {
		return self, refused(http.StatusForbidden, "No Slack account in this workspace has your e-mail address.")
	}
	in := false
	if err == nil {
		in, err = slack.IsMember(v.Context(), channel, self.ID)
	}
	if s, ok := errors.AsType[*slacktransport.Error](err); ok {
		return self, refused(http.StatusBadGateway, "Slack does not say whether you are one ("+s.Code+"). Try again later.")
	}
	if err == nil && !in {
		err = refused(http.StatusForbidden, "You are not in it.")
	}
	return self, err
}

func (v *visit) editor(channel, what string) (settings.Editor, error) {
	self, err := v.slackSelf(channel, what)
	return settings.Editor{Actor: v.Actor(), Member: self.ID}, err
}

func (v *visit) mustHaveMember(channel, user string) error {
	slack, err := v.Guard.Slack(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return err
	}
	in, err := slack.IsMember(v.Context(), channel, user)
	if s, ok := errors.AsType[*slacktransport.Error](err); ok {
		return &refusal{http.StatusBadGateway, "Slack does not say whether " + user + " is in this channel (" + s.Code + "). Try again later."}
	}
	if err != nil || in {
		return err
	}
	return &settings.Invalid{Text: user + " is not a member of this channel."}
}

func (u *UI) people(ctx context.Context, team string, ids []string) func(id string) string {
	found := map[string]slackapi.User{}
	if slack, err := u.Guard.Slack(ctx, team); err == nil {
		found = u.People.Of(ctx, slack, team, ids)
	}
	return func(id string) string {
		if name := found[id].Shown(); name != "" {
			return name + " (" + id + ")"
		}
		return id
	}
}
