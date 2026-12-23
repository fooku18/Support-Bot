package ui

import (
	"errors"
	"net/http"

	"lumi/internal/slacktransport"
)

func (v *visit) mustBeInChannel(channel, what string) error {
	if v.Session.Admin {
		return nil
	}
	refused := func(status int, reason string) error {
		return &refusal{status, "Only members of this channel can change its " + what + ". " + reason}
	}
	if !v.Session.Single {
		return refused(http.StatusForbidden, "Your account has a password and no e-mail address, so nobody can tell whether you are one. Sign in with single sign-on, or ask an administrator.")
	}
	in, err := v.isInChannel(channel)
	if slacktransport.Code(err) == "users_not_found" {
		return refused(http.StatusForbidden, "No Slack account in this workspace has your e-mail address.")
	}
	if s, ok := errors.AsType[*slacktransport.Error](err); ok {
		return refused(http.StatusBadGateway, "Slack does not say whether you are one ("+s.Code+"). Try again later.")
	}
	if err == nil && !in {
		return refused(http.StatusForbidden, "You are not in it.")
	}
	return err
}

func (v *visit) isInChannel(channel string) (bool, error) {
	slack, err := v.Guard.Slack(v.Context(), v.Workspace.TeamID)
	if err != nil {
		return false, err
	}
	person, err := slack.UserByEmail(v.Context(), v.Session.Name)
	if err != nil {
		return false, err
	}
	return slack.IsMember(v.Context(), channel, person.ID)
}
