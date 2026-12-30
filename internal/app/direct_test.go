package app

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/codemode"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/integrations/web"
	"lumi/internal/pagereader"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const directChat = "D0E2EP0001"

func giveDirect(h *house.House, kinds []tool.Integration) {
	h.T.Helper()
	h.DirectOn()
	given := map[string]string{}
	for _, k := range kinds {
		if k.Name == settings.Remote {
			continue
		}
		c, err := rig.Connect(h.T.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		given[k.Name] = c.ID
	}
	_, err := h.Settings.Assign(h.T.Context(), rig.Actor, fakeslack.TeamID, settings.DirectID, given)
	h.Must(err)
}

func TestARunInADirectMessageOnlyReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-13", "DIR-15")
	h := house.New(t)
	slack := slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now}
	board := progress.New(t.Context(), h.DB, h.Guard, h.Log)
	noop := func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "done"}, nil
	}
	changing := tool.Integration{Kind: settings.Kind{Name: "changing", Title: "Changing"}, Tools: func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
		return []tool.Tool{
			tool.New(tool.Spec{Name: "read_there", Description: "Read there.", Input: schema.Object()}, noop),
		}, nil
	}}
	box := &tool.Toolbox{Settings: h.Settings, Log: h.Log, Own: own(board), Kinds: []tool.Integration{
		slacktool.Integration(slack), web.Reading(web.Pages{Reader: &pagereader.Reader{}, DB: h.DB}), web.Searching(true), codemode.Integration(h.Log), changing,
		remotemcp.Integration(h.Settings, http.DefaultClient, h.Log),
	}}
	giveDirect(h, box.Kinds)
	for label, slug := range map[string]string{"Given here": "given", "Not given": "elsewhere"} {
		c, err := rig.WorkingServer(t.Context(), h.Settings, slug, label, true)
		h.Must(err)
		if slug == "given" {
			h.Must(rig.GiveServers(t.Context(), h.Settings, settings.DirectID, c.ID))
		}
	}
	offered := offer(box, board, h.Searches, h.Timer, crosspost.Poster{Guard: h.Guard, Search: slack.Channels, Log: h.Log, Now: h.Clock.Now, Sleep: h.Clock.Sleep}.Tools())
	chat := h.Chat(directChat, rig.Requester)
	first := chat.Ask("", "STUB_REPLY hello")
	chat.Posted(first.Thread, "hello")
	h.Idle()
	if !h.Searches.Allow(first) {
		t.Error("a direct message brings no token for the search of Slack")
	}
	var id string
	h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs").Scan(&id))
	const always = "chart execute_typescript mcp_call mcp_describe_tools read_there slack_get_user slack_lookup_user_by_email slack_read_message slack_search_messages update_steps web_fetch web_search"
	for _, kind := range []string{run.Mention, run.Again, run.AgainReads, run.Reply} {
		r := run.Run{ID: id, TeamID: fakeslack.TeamID, ChannelID: directChat, ThreadTS: "1.0", UserID: rig.Requester, Kind: kind}
		h.Searches.Keep(r.Subject(), "synthetic")
		got, err := offered(t.Context(), r, settings.Channel{CrossPost: true})
		h.Must(err)
		var names []string
		for _, one := range slices.DeleteFunc(got.Tools, r.Without) {
			names = append(names, one.Name)
		}
		if got.Searches > 0 {
			names = append(names, "web_search")
		}
		slices.Sort(names)
		if have := strings.Join(names, " "); have != always {
			t.Errorf("%s:\n has %s\nwant %s", kind, have, always)
		}
		if all := strings.Join(got.System, "\n"); strings.Contains(all, "mcp_servers_off_here") || strings.Contains(all, "Not given") {
			t.Errorf("%s reads which servers are off: %s", kind, all)
		}
	}
}

func TestAScriptInADirectMessageListsNoThreads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-13")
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
	giveDirect(h, box.Kinds)
	offered = offer(box, board, h.Searches, h.Timer, nil)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		text := r.AllText()
		switch {
		case strings.Contains(text, "by name: "):
			return fakemodel.Text(text)
		case strings.Contains(text, `{"success":`):
			return fakemodel.Tool("read_by_name", map[string]string{})
		case r.HasTool("execute_typescript"):
			return fakemodel.Tool("execute_typescript", map[string]string{"code": `return 'the script has ' + typeof external_slack_channel_threads + ' and ' + typeof external_slack_get_user;`})
		}
		return fakemodel.Tool("search_tools", map[string]string{"query": "run a typescript program"})
	})
	chat := h.Chat(directChat, rig.Requester)
	said := chat.Posted(chat.Say("", "Which threads are there?"), "by name: ").Plain()
	if !rig.Has(said, "the script has undefined and function", `by name: There is no tool named "slack_channel_threads" here now.`) {
		t.Errorf("a script: %s", said)
	}
}
