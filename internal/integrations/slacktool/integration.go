package slacktool

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

const (
	Link    = "slack_read_message"
	Threads = "slack_channel_threads"
	Search  = "slack_search_messages"
)

type Slack struct {
	Guard    *access.Guard
	Settings *settings.Store
	People   *slackapi.People
	Actions  *Actions
	Log      *slog.Logger
	Now      func() time.Time
	reads    *budget
}

var Kind = settings.Kind{Name: "slack", Title: "Slack", About: "Reads linked messages and earlier threads of the channel, searches messages in public channels and looks up people. It never posts.", Ask: "Has anyone reported this error before?"}

func Integration(s Slack) tool.Integration {
	s.reads = &budget{now: s.Now, taken: map[string][]time.Time{}}
	return tool.Integration{
		Kind: Kind,
		Tools: func(ctx context.Context, c settings.Connection, _ settings.Credential) ([]tool.Tool, error) {
			workspace, err := s.Settings.Workspace(ctx, c.TeamID)
			if err != nil {
				return nil, err
			}
			tools := []tool.Tool{s.user(), s.byEmail(), s.link(), s.threads()}
			if workspace.Allows("search:read.public") {
				tools = append(tools, s.search())
			}
			return tools, nil
		},
		Probe: s.probe,
	}
}

var refusals = []string{"invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"}

func (s Slack) probe(ctx context.Context, c settings.Connection, _ settings.Credential) error {
	slack, err := s.Guard.Slack(ctx, c.TeamID)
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
}

func no(format string, args ...any) tool.Result {
	return tool.Result{Text: fmt.Sprintf(format, args...), Error: true}
}

var noFeature = []string{"missing_scope", "not_allowed_token_type", "feature_not_enabled", "not_enabled", "access_denied", "team_not_eligible"}

func trouble(err error, withoutScope string) error {
	text, code := "Slack could not be read right now; do not retry in this turn.", slacktransport.Code(err)
	switch {
	case strings.Contains(code, "action_token"):
		text = expired
	case slacktransport.RetryAfter(err) > 0:
		text = "Slack rate limit reached; do not retry now."
	case slices.Contains(refusals, code) || code == "no_permission":
		text = "Slack rejected the workspace's bot token (revoked or the app was uninstalled)."
	case slices.Contains(noFeature, code):
		text = withoutScope
	}
	return fmt.Errorf("%s (%w)", text, err)
}
