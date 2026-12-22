package slacktool

import (
	"context"
	"encoding/json"
	"fmt"

	"lumi/internal/access"
	"lumi/internal/schema"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

type profile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	RealName    string `json:"realName"`
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
	TimeZone    string `json:"timeZone"`
	IsBot       bool   `json:"isBot"`
	IsDeleted   bool   `json:"isDeleted"`
}

func User(guard *access.Guard) tool.Tool {
	type input struct{ User string }
	return tool.New(tool.Spec{
		Name:        "slack_get_user",
		Description: "Read the profile of one Slack user by ID: name, email, time zone, and whether it is a bot or a deactivated account. Use it to name a person you only know by ID.",
		Input:       schema.Object(schema.Need("user", schema.String("Slack user ID, for example U0123456789").Like(`^[UW][A-Z0-9]{7,20}$`))),
	}, func(ctx context.Context, r tool.Request, in input) (tool.Result, error) {
		slack, err := guard.Slack(ctx, r.Team)
		if err != nil {
			return tool.Result{}, err
		}
		u, err := slack.User(ctx, in.User)
		if slacktransport.Code(err) == "user_not_found" {
			return tool.Result{Text: "No user with this ID is visible to the workspace.", Error: true}, nil
		}
		if err != nil {
			return tool.Result{}, fmt.Errorf("the profile did not arrive: %w", err)
		}
		raw, err := json.Marshal(profile{u.ID, u.Name, u.RealName, u.Profile.DisplayName, u.Profile.Email, u.TZ, u.IsBot, u.Deleted})
		return tool.Result{Text: string(raw)}, err
	})
}
