package slacktool_test

import (
	"net/url"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestTheSlackConnectionIsCheckedWithTheBotToken(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-17")
	r := rig.New(t)
	slack := slacktool.Integration(slacktool.Slack{Guard: r.Guard})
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
