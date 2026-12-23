package slackapi

import (
	"context"
	"regexp"
	"strings"

	"lumi/internal/slacktransport"
)

const mostChannelPages = 50

func (c *Client) OwnChannels(ctx context.Context) ([]Channel, error) {
	const method = "users.conversations"
	var all []Channel
	seen, cursor := map[string]bool{}, ""
	for range mostChannelPages {
		var out struct {
			Channels []Channel
			Next     struct {
				Cursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.read(ctx, method, slacktransport.Params{"types": "public_channel,private_channel", "exclude_archived": true, "limit": perPage, "cursor": cursor}, &out); err != nil {
			return nil, err
		}
		for _, one := range out.Channels {
			if one.ID != "" && !seen[one.ID] {
				seen[one.ID] = true
				all = append(all, one)
			}
		}
		if cursor = out.Next.Cursor; cursor == "" {
			return all, nil
		}
	}
	return nil, &slacktransport.Error{Method: method, Code: "too_many_pages"}
}

func (c *Client) BotName(ctx context.Context, id string) (string, error) {
	var out struct{ Bot struct{ Name string } }
	err := c.read(ctx, "bots.info", slacktransport.Params{"bot": id}, &out)
	return cleanName(out.Bot.Name), err
}

type Installation struct {
	Identity
	Name      string
	Token     string
	Scopes    string
	Installer string
}

type Refused struct{ Reason string }

func (r *Refused) Error() string { return r.Reason }

var (
	teamID = regexp.MustCompile(`^T[A-Z0-9]+$`)
	botID  = regexp.MustCompile(`^B[A-Z0-9]+$`)
)

func Install(ctx context.Context, t *slacktransport.Transport, clientID, clientSecret, code, callback string) (Installation, error) {
	var out struct {
		TokenType string `json:"token_type"`
		Token     string `json:"access_token"`
		Scope     string
		BotUser   string `json:"bot_user_id"`
		Whole     bool   `json:"is_enterprise_install"`
		Team      struct{ ID, Name string }
		Installer struct{ ID string } `json:"authed_user"`
	}
	if err := t.Call(ctx, "", "oauth.v2.access", slacktransport.Params{"client_id": clientID, "client_secret": clientSecret, "code": code, "redirect_uri": callback}, &out); err != nil {
		return Installation{}, err
	}
	if out.Whole {
		return Installation{}, &Refused{"The app was installed for a whole organization. Install it in one workspace."}
	}
	if out.TokenType != "bot" || !strings.HasPrefix(out.Token, "xoxb-") || !teamID.MatchString(out.Team.ID) {
		return Installation{}, &Refused{"Slack returned no token of a bot for the workspace."}
	}
	who, err := New(t, out.Token).Identity(ctx)
	if err != nil {
		return Installation{}, err
	}
	if who.TeamID != out.Team.ID || who.UserID != out.BotUser || !botID.MatchString(who.BotID) {
		return Installation{}, &Refused{"The token belongs to another workspace or bot than Slack names."}
	}
	return Installation{Identity: who, Name: cleanName(out.Team.Name), Token: out.Token, Scopes: out.Scope, Installer: out.Installer.ID}, nil
}
