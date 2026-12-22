package slacktool

import (
	"context"
	"slices"

	"lumi/internal/access"
	"lumi/internal/settings"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

var refusals = []string{"invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"}

func Integration(guard *access.Guard) tool.Integration {
	return tool.Integration{
		Kind: settings.Kind{Name: "slack", Title: "Slack", About: "Looks up people of the workspace. It never posts.", Ask: "Has anyone reported this error before?"},
		Tools: func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
			return []tool.Tool{User(guard)}, nil
		},
		Probe: func(ctx context.Context, c settings.Connection, _ settings.Credential) error {
			slack, err := guard.Slack(ctx, c.TeamID)
			if err != nil {
				return err
			}
			who, err := slack.Identity(ctx)
			if code := slacktransport.Code(err); slices.Contains(refusals, code) {
				return tool.Refused("Slack refuses the bot token (%s). Install the app in the workspace again.", code)
			}
			if err == nil && who.TeamID != c.TeamID {
				return tool.Refused("The bot token belongs to another workspace (%s). Install the app in this one again.", who.TeamID)
			}
			return err
		},
	}
}
