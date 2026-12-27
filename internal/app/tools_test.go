package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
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
	"lumi/internal/schema"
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
	spec.Covers(t, "FBK-11", "FBK-20", "MEN-3", "REP-33", "SLT-12", "SLT-22", "WCH-16", "WEB-6")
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
		list   = "slack_channel_threads "
		thread = list + "web_fetch web_search "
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
		{[]string{run.Schedule}, false, always + list, always + list},
		{[]string{run.Webhook}, false, always, always},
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

func TestWhichScriptListsTheThreadsOfItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-12", "SLT-22")
	h := house.New(t)
	h.Stop()
	h.Tools = func(run.Run) []tool.Tool { return nil }
	var offered func(context.Context, run.Run, settings.Channel) (tool.Offered, error)
	h.Parts = []run.Part{{Offer: func(ctx context.Context, r run.Run, c settings.Channel) (tool.Offered, error) {
		return offered(ctx, r, c)
	}}}
	h.Start()
	slack := slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now}
	past := tool.Integration{Kind: settings.Kind{Name: "past", Title: "Past the script"}, Combine: func(reads tool.Reads) tool.Tool {
		return tool.New(tool.Spec{Name: "read_by_name", Description: "Read by name.", Always: true, Input: schema.Object()}, func(ctx context.Context, r tool.Request, _ struct{}) (tool.Result, error) {
			result, err := reads.Call(ctx, r, "1", slacktool.Threads, json.RawMessage(`{}`))
			return tool.Result{Text: "by name: " + result.Text}, err
		})
	}}
	board := progress.New(t.Context(), h.DB, h.Guard, h.Log)
	box := &tool.Toolbox{Settings: h.Settings, Log: h.Log, Own: own(board), Kinds: []tool.Integration{slacktool.Integration(slack), codemode.Integration(h.Log), past}}
	for _, k := range box.Kinds {
		c, err := rig.Connect(t.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{k.Name: c.ID})
		h.Must(err)
	}
	offered = offer(box, board, h.Searches, h.Timer, nil)
	h.Say(rig.Colleague, "", "disk full on db-3")

	const program = `
		if (typeof external_slack_channel_threads === 'undefined') {
			const missing = await Promise.resolve().then(() => external_slack_channel_threads({})).catch((e) => e.name);
			return 'no list: ' + missing;
		}
		const texts = async () => (await external_slack_channel_threads({ query: 'disk' })).data.threads.map((t) => t.root.text);
		return [...await texts(), ...await texts()].join(' and ');`
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		text := r.AllText()
		switch {
		case strings.Contains(text, "by name: "):
			return fakemodel.Text(text)
		case strings.Contains(text, `{"success":`):
			return fakemodel.Tool("read_by_name", map[string]string{})
		case r.HasTool("execute_typescript"):
			return fakemodel.Tool("execute_typescript", map[string]string{"code": program})
		}
		return fakemodel.Tool("search_tools", map[string]string{"query": "run a typescript program"})
	})
	creator, name, instructions, cron, zone := rig.Requester, "Alerts", "Sum up the alerts.", "0 * * * *", "UTC"
	add := func(kind string, edit settings.TriggerEdit) settings.Trigger {
		edit.Name, edit.Instructions, edit.Creator = &name, &instructions, &creator
		one, err := h.Settings.AddTrigger(t.Context(), settings.Editor{Actor: rig.Actor}, fakeslack.TeamID, rig.Channel, kind, edit)
		h.Must(err)
		return one
	}
	add(settings.Schedule, settings.TriggerEdit{Cron: &cron, Zone: &zone})
	h.Clock.Advance(time.Hour)
	h.Due()
	said := h.InChannel("⏰ Schedule").Plain()
	if !rig.Has(said, `"result":"disk full on db-3 and disk full on db-3"`, `by name: {"threads":[`) {
		t.Errorf("a schedule: %s", said)
	}
	h.Idle()

	delivery := httptest.NewRequest("POST", "http://lumi.example.com"+add(settings.Webhook, settings.TriggerEdit{}).Path(), strings.NewReader("List the threads of the channel."))
	delivery.Header.Set("X-Forwarded-Proto", "https")
	h.Timer.Hooks().ServeHTTP(httptest.NewRecorder(), delivery)
	h.Due()
	said = h.InChannel("⚡ Webhook").Plain()
	if !rig.Has(said, `"result":"no list: ReferenceError"`, `by name: There is no tool named "slack_channel_threads" here now.`) || strings.Contains(said, "db-3") {
		t.Errorf("a webhook: %s", said)
	}
}
