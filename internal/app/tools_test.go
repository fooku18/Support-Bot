package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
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
	"lumi/internal/integrations/remotemcp"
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
	spec.Covers(t, "FBK-11", "FBK-20", "MEN-3", "REP-33", "SLT-12", "SLT-22", "WCH-16", "WEB-6", "CTL-41", "PLN-57", "XPO-9", "XPO-10")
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
		press  = "channel_schedules channel_webhooks "
		share  = "slack_cross_post "
		member = "slack_member_channels "
	)
	for _, one := range []struct {
		kinds       []string
		app         bool
		all, guided string
	}{
		{[]string{run.Mention, run.Reply, run.NewMessage, run.Again, run.AgainReads, run.Change}, false, always + thread + steps + search + link + later + press + share + member, always + thread + steps + press + share},
		{[]string{run.Steer}, false, always + thread + steps + search + link + later + press, always + thread + steps + press},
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

func TestEveryToolIsDeclaredInAFormProvidersTake(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-24", "TOL-25")
	h := house.New(t)
	slack := slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now}
	given := map[string]string{
		"gitlab":     `{"host":"gitlab.example.com"}`,
		"atlassian":  `{"site":"example.atlassian.net","cloudId":"01234567-89ab-cdef-0123-456789abcdef","email":"bot@example.com"}`,
		"datadog":    `{"site":"datadoghq.eu"}`,
		"cloudflare": `{"zones":["0123456789abcdef0123456789abcdef"]}`,
	}
	reading := web.Reading(web.Pages{Reader: &pagereader.Reader{}, DB: h.DB})
	kinds := append(slices.DeleteFunc(integrations(Config{}, h.DB, &llm.Catalog{}, slack), func(k tool.Integration) bool { return k.Name == reading.Name }), reading)
	all := slices.Concat(own(progress.New(t.Context(), h.DB, h.Guard, h.Log)), h.Timer.Tools(), crosspost.Poster{}.Tools(), []tool.Tool{run.AskUser(h.Clock.Now, true)})
	for _, k := range kinds {
		credential := settings.Credential{}
		for _, f := range k.Fields {
			if f.Secret {
				credential[f.Name] = "synthetic"
			}
		}
		if k.Tools != nil {
			its, err := k.Tools(t.Context(), settings.Connection{TeamID: fakeslack.TeamID, Kind: k.Name, Settings: json.RawMessage(given[k.Name])}, credential)
			if err != nil || len(its) == 0 && !k.Searches {
				t.Fatalf("%s has %d tools: %v", k.Name, len(its), err)
			}
			all = append(all, its...)
		}
		if k.Together != nil {
			shared, err := k.Together(t.Context(), nil)
			h.Must(err)
			all = append(all, shared.Tools...)
		}
	}
	for _, k := range kinds {
		if k.Combine != nil {
			all = append(all, k.Combine(tool.Reads{Tools: all}))
		}
	}
	offered := tool.Discover(all, nil)
	request := llm.Request{Messages: []llm.Message{{Role: llm.User, Blocks: []llm.Block{{Kind: llm.Text, Text: "Hello."}}}}}
	for _, one := range offered.Tools {
		request.Tools = append(request.Tools, llm.ToolDef{Name: one.Name, Description: one.Description, Input: one.Input})
	}
	for _, one := range offered.Findable {
		request.Findable = append(request.Findable, llm.ToolDef{Name: one.Name, Description: one.Description, Input: one.Input})
	}
	fake := fakemodel.New()
	server := httptest.NewTLSServer(fake.Handler())
	t.Cleanup(server.Close)
	models, err := llm.Open(`[{"key":"claude","route":"anthropic","model":"claude-opus-5-6"}]`, "claude", llm.Connections{Anthropic: llm.Connection{URL: server.URL + "/v1", Key: fakemodel.Key}}, server.Client(), func(llm.Model, int, *llm.Failure, time.Duration) {})
	h.Must(err)
	_, err = models.Send(t.Context(), models.Model("claude"), request)
	h.Must(err)
	if refused := fake.Violations(); len(refused) > 0 || len(offered.Findable) < 25 {
		t.Errorf("%d tools can be found, refused: %v", len(offered.Findable), refused)
	}
}

func TestTheModelReadsWhichServersAreOffHere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-46", "MCP-47", "MCP-48")
	h := house.New(t)
	h.Stop()
	h.Tools = func(run.Run) []tool.Tool { return nil }
	box := &tool.Toolbox{Settings: h.Settings, Log: h.Log, Kinds: []tool.Integration{remotemcp.Integration(h.Settings, http.DefaultClient, h.Log)}}
	offered := offer(box, progress.New(t.Context(), h.DB, h.Guard, h.Log), h.Searches, h.Timer, nil)
	h.Parts = []run.Part{{Offer: offered}}
	h.Start()
	server := func(slug, label string, forMembers bool) settings.Connection {
		c, err := rig.WorkingServer(t.Context(), h.Settings, slug, label, forMembers)
		h.Must(err)
		return c
	}
	change := func(sql string, args ...any) {
		t.Helper()
		_, err := h.DB.Exec(t.Context(), sql, args...)
		h.Must(err)
	}

	given := server("given", "Given here", true)
	server("archive", "Order <archive>", false)
	server("surveys", "Customer surveys", true)
	server("off", "Turned off", true)
	server("broken", "With a problem", true)
	server("empty", "Without a tool", true)
	server("withdrawn", "Without an allowed tool", true)
	server("elsewhere", "Of another workspace", true)
	const other = "T0E2EOTHER"
	h.Must(h.Settings.Pair(t.Context(), rig.Actor, settings.Workspace{TeamID: other, Name: "Other", BotUserID: "U0E2EOTHER", BotID: "B0E2EOTHER"}, "xoxb-other"))
	change("update connections set enabled = false where label = 'Turned off'")
	change("update connections set problem = 'refused' where label = 'With a problem'")
	change("delete from mcp_tools using connections c where c.id = connection_id and c.label = 'Without a tool'")
	change("update mcp_tools set denied = true from connections c where c.id = connection_id and c.label = 'Without an allowed tool'")
	change("update connections set team_id = $1 where label = 'Of another workspace'", other)

	const first, last = "<mcp_servers_off_here>\nMCP servers of this workspace that this channel doesn't have. You cannot use them.", "\n- Customer surveys: a full member of the channel can add it\n%s- Order &lt;archive&gt;: an administrator adds it\n</mcp_servers_off_here>"
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "no tool named") {
			return fakemodel.Text("It is off here.")
		}
		return fakemodel.Tool("mcp_call", map[string]any{"server": "archive", "tool": "read_page", "arguments": map[string]any{}})
	})
	thread := h.Mention(rig.Requester, "", "Look into the order archive.")
	h.Posted(thread, "It is off here.")
	if asked := h.Model.Requests()[0].SystemText(); !strings.Contains(asked, "Order &lt;archive&gt;: an administrator adds it") {
		t.Errorf("the request to the model lacks the list: %s", asked)
	}
	h.Idle()
	var id string
	h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs").Scan(&id))

	list := func(kind string) string {
		t.Helper()
		r := run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: rig.Channel, ThreadTS: "1.0", UserID: rig.Requester, Kind: kind}
		if kind == run.Schedule || kind == run.Webhook {
			r.ThreadTS = ""
		}
		got, err := offered(t.Context(), r, settings.Channel{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Enabled: true})
		h.Must(err)
		var lists []string
		for _, part := range got.System {
			if strings.Contains(part, "<mcp_servers_off_here>") {
				lists = append(lists, part)
			}
		}
		return strings.Join(lists, "\n\n")
	}
	check := func(when, also string) {
		t.Helper()
		got := list(run.Mention)
		if want := strings.Replace(last, "%s", also, 1); !strings.HasPrefix(got, first) || !strings.HasSuffix(got, "never say what it contains."+want) {
			t.Errorf("%s the model reads %q, want at the end %q", when, got, want)
		}
	}
	check("without any server", "- Given here: a full member of the channel can add it\n")
	h.Must(rig.GiveServers(t.Context(), h.Settings, rig.Channel, given.ID))
	check("with a server", "")

	desk, err := box.Offer(t.Context(), fakeslack.TeamID, rig.Channel, id, nil)
	h.Must(err)
	dispatch := tool.Dispatcher{Guard: h.Guard, Log: h.Log, Latch: func(context.Context, string) error { return nil }}
	refused, err := dispatch.Call(t.Context(), desk.Tools, "mcp_call", tool.Request{
		Subject: h.Ask(rig.Requester, "", "go"), Run: id, Call: "1", Input: json.RawMessage(`{"server":"archive","tool":"read_page","arguments":{}}`),
	})
	h.Must(err)
	if want := `There is no MCP server "archive" in this channel. There are: given.`; !refused.Error || refused.Text != want {
		t.Errorf("a call of a server that is off says %+v, want %q", refused, want)
	}

	for _, kind := range []string{run.FollowUp, run.Reply, run.BotMention, run.Alert} {
		if list(kind) == "" {
			t.Errorf("%s does not get the list", kind)
		}
	}
	for _, kind := range []string{run.Schedule, run.Webhook, run.Comment, run.Repair} {
		if got := list(kind); got != "" {
			t.Errorf("%s reads %q", kind, got)
		}
	}
	change("update connections set enabled = false where label in ('Customer surveys', 'Order <archive>')")
	if got := list(run.Mention); got != "" {
		t.Errorf("without a server to add the model reads %q", got)
	}
	change("update connections set enabled = true where label in ('Customer surveys', 'Order <archive>')")
	h.Must(h.Settings.SeeShared(t.Context(), fakeslack.TeamID, rig.Channel, true))
	if got := list(run.Mention); got != "" {
		t.Errorf("in a channel that became shared the model reads %q", got)
	}
	h.Must(h.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
	if got := list(run.Mention); got != "" {
		t.Errorf("in a shared channel that an administrator confirmed the model reads %q", got)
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
