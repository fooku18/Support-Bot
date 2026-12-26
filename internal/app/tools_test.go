package app

import (
	"log/slog"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/codemode"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/integrations/web"
	"lumi/internal/llm"
	"lumi/internal/pagereader"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestEveryKindOfToolHasAQuestionToTry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-11")
	for _, k := range described(integrations(Config{}, nil, &llm.Catalog{}, slacktool.Slack{Log: slog.New(slog.DiscardHandler)})) {
		if k.Ask == "" || k.Title == "" {
			t.Errorf("!help cannot show %q: %+v", k.Name, k)
		}
		if k.About == "" {
			t.Errorf("the settings pages cannot say what %q does", k.Name)
		}
	}
}

func TestWhichRunHasWhichTool(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FBK-11", "FBK-20", "MEN-3", "REP-33", "SLT-12", "WCH-16", "WEB-6")
	h := house.New(t)
	slack := slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now}
	board := progress.New(t.Context(), h.DB, h.Guard, h.Log)
	box := &tool.Toolbox{Settings: h.Settings, Log: h.Log, Own: own(board), Kinds: []tool.Integration{
		slacktool.Integration(slack), web.Reading(web.Pages{Reader: &pagereader.Reader{}, DB: h.DB}), web.Searching(true), codemode.Integration(h.Log),
	}}
	for _, k := range box.Kinds {
		c, err := rig.Connect(t.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{k.Name: c.ID})
		h.Must(err)
	}
	offered := offer(box, board, h.Searches, h.Timer, crosspost.Poster{Guard: h.Guard, Search: slack.Channels, Log: h.Log, Now: h.Clock.Now, Sleep: h.Clock.Sleep}.Tools())
	h.Mention(rig.Requester, "", "Hello.")
	h.Idle()
	var id string
	h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs").Scan(&id))
	const (
		always = "chart execute_typescript slack_get_user slack_lookup_user_by_email "
		thread = "slack_channel_threads web_fetch web_search "
		steps  = "update_steps "
		search = "slack_search_messages "
		link   = "slack_read_message "
		later  = "schedule_followup "
		press  = "channel_schedules channel_webhooks slack_cross_post slack_member_channels "
	)
	for _, one := range []struct {
		kinds       []string
		app         bool
		all, guided string
	}{
		{[]string{run.Mention, run.Reply, run.NewMessage, run.Again, run.AgainReads, run.Change}, false, always + thread + steps + search + link + later + press, always + thread + steps + press},
		{[]string{run.BotMention, run.Alert}, true, always + thread + steps + search + link, always + thread + steps},
		{[]string{run.AgainOther}, false, always + thread + steps, always + thread + steps},
		{[]string{run.AgainApp}, true, always + thread + steps, always + thread + steps},
		{[]string{run.FollowUp}, false, always + thread + link, always + thread},
		{[]string{run.Schedule, run.Webhook}, false, always, always},
		{[]string{run.Repair}, false, steps, steps},
		{[]string{run.Comment}, false, "", ""},
	} {
		for _, kind := range one.kinds {
			for guided, want := range map[bool]string{false: one.all, true: one.guided} {
				r := run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: rig.Channel, ThreadTS: "1.0", UserID: rig.Requester, Kind: kind, Guided: guided}
				if kind == run.Schedule || kind == run.Webhook {
					r.ThreadTS = ""
				}
				if one.app {
					r.UserID = "B0123456789"
				}
				h.Searches.Keep(r.Subject(), "synthetic")
				got, err := offered(t.Context(), r, settings.Channel{CrossPost: true})
				h.Must(err)
				var names []string
				for _, one := range slices.DeleteFunc(got.Tools, r.Without) {
					names = append(names, one.Name)
					if one.Name == web.Fetch && !one.Public {
						t.Error("a script can read pages")
					}
				}
				if got.Searches > 0 {
					names = append(names, "web_search")
				}
				wanted := strings.Fields(want)
				slices.Sort(names)
				slices.Sort(wanted)
				if !slices.Equal(names, wanted) {
					t.Errorf("%s, guided %t:\n has %v\nwant %v", kind, guided, names, wanted)
				}
			}
		}
	}
}
