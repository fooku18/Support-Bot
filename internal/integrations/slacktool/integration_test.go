package slacktool_test

import (
	"net/url"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestAScopeTheSlackAppLacks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-40", "SLT-21")
	r := rig.New(t)
	slack := slacktool.Integration(slacktool.Slack{Guard: r.Guard, Settings: r.Settings})
	box := &tool.Toolbox{Settings: r.Settings, Kinds: []tool.Integration{slack}, Log: r.Log}
	c, err := rig.Connect(t.Context(), r.Settings, slack.Kind, "Slack", nil, nil)
	r.Must(err)
	for lost, want := range map[string]string{
		"":                                    "",
		"search:read.public":                  "The Slack app lacks the scope search:read.public for searching messages. Add it to the app and install the app again with Add to Slack.",
		"search:read.public,users:read.email": "The Slack app lacks the scope search:read.public for searching messages and users:read.email for finding people by e-mail address. Add it to the app and install the app again with Add to Slack.",
	} {
		r.Must(r.Settings.Pair(t.Context(), rig.Actor, settings.Workspace{TeamID: c.TeamID, Name: "E2E", BotUserID: fakeslack.BotUser, BotID: fakeslack.BotID, Scopes: "users:read,search:read.public"}, fakeslack.BotToken))
		r.Slack.Lack(strings.Split(lost, ",")...)
		now, err := r.Settings.Connection(t.Context(), c.TeamID, c.ID)
		r.Must(err)
		r.Must(box.Check(t.Context(), now))
		if now, err = r.Settings.Connection(t.Context(), c.TeamID, c.ID); err != nil || now.Warning != want || now.Problem != "" || now.CheckedAt == nil {
			t.Errorf("without the scopes %q: %+v, %v", lost, now, err)
		}
	}
}

func TestTheSlackConnectionIsCheckedWithTheBotToken(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-17")
	r := rig.New(t)
	slack := slacktool.Integration(slacktool.Slack{Guard: r.Guard, Settings: r.Settings})
	box := &tool.Toolbox{Settings: r.Settings, Kinds: []tool.Integration{slack}, Log: r.Log}
	c, err := rig.Connect(t.Context(), r.Settings, slack.Kind, "Slack", nil, nil)
	r.Must(err)
	problem := func() string {
		c, err := r.Settings.Connection(t.Context(), c.TeamID, c.ID)
		r.Must(err)
		return c.Problem
	}
	r.Must(box.Check(t.Context(), c))
	if got := problem(); got != "" {
		t.Errorf("a good token shows %q", got)
	}
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "auth.test" {
			return &fakeslack.Fault{Error: "token_revoked"}
		}
		return nil
	})
	r.Must(box.Check(t.Context(), c))
	if got := problem(); got != "Slack refuses the bot token (token_revoked). Install the app in the workspace again." {
		t.Errorf("a revoked token shows %q", got)
	}
	r.Slack.SetFault(nil)
	r.Must(rig.Pair(t.Context(), r.Settings))
	if got := problem(); got != "" {
		t.Errorf("after pairing again it still shows %q", got)
	}
	other := settings.Workspace{TeamID: "T0E2E00002", Name: "Other", BotUserID: fakeslack.BotUser}
	r.Must(r.Settings.Pair(t.Context(), rig.Actor, other, fakeslack.BotToken))
	label := "Slack"
	c, err = r.Settings.SaveConnection(t.Context(), rig.Actor, other.TeamID, "", slack.Kind, settings.Edit{Label: &label})
	r.Must(err)
	r.Must(box.Check(t.Context(), c))
	if got := problem(); got != "The bot token belongs to another workspace ("+fakeslack.TeamID+"). Install the app in this one again." {
		t.Errorf("a token of another workspace shows %q", got)
	}
}
