package opcache_test

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/codemode"
	"lumi/internal/integrations/web"
	"lumi/internal/opcache"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const both = reads + " " + records

func TestAPrivateChannelKeepsItsNotes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-11")
	b := newBench(t)
	everybody := []string{fakeslack.BotUser, rig.Requester, rig.Colleague}
	b.open(fakeslack.Channel{ID: "C0E2EC0004", Name: "stored", Members: everybody}, settings.Place{Private: true})
	b.open(fakeslack.Channel{ID: "C0E2EC0005", Name: "unsaid", Members: everybody, Flags: map[string]any{"is_private": nil}}, settings.Place{})
	b.open(fakeslack.Channel{ID: "C0E2EC0006", Name: "live", Members: everybody, Private: true}, settings.Place{})
	b.leaves("service:public")
	for _, channel := range []string{closed, "C0E2EC0004", "C0E2EC0005", "C0E2EC0006"} {
		got := b.records(b.asks(channel, rig.Requester), about("service:hidden", "It is slow.", given{"channel_only": false}))
		if got.Note.Scope != "channel" {
			t.Errorf("%s: %+v", channel, got)
		}
		if seen := b.sees(channel, rig.Colleague); keys(seen.Notes) != "service:public service:hidden" && keys(seen.Notes) != "service:hidden service:public" {
			t.Errorf("%s reads %+v", channel, seen)
		}
	}
	if seen := b.sees(rig.Channel, rig.Colleague); keys(seen.Notes) != "service:public" {
		t.Errorf("a public channel reads %+v", seen)
	}
}

func TestASharedOrATestChannelHasNoNotes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-12")
	b := newBench(t)
	b.open(fakeslack.Channel{ID: "C0E2EC0004", Name: "shared", Members: []string{fakeslack.BotUser, rig.Requester}, Shared: true}, settings.Place{Shared: true})
	nothing := func(channel string) {
		t.Helper()
		if offered := b.offers(b.asks(channel, rig.Requester)); len(offered.Tools) != 0 || len(offered.System) != 0 {
			t.Errorf("%s: %+v", channel, offered)
		}
	}
	nothing("C0E2EC0004")
	if got := b.named(b.asks(other, rig.Requester)); got != both {
		t.Errorf("another channel has %q", got)
	}
	b.Must(b.Settings.MarkTest(t.Context(), rig.Actor, fakeslack.TeamID, other, true))
	nothing(other)
}

func TestAGuestReadsOnlyTheirChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-13")
	b := newBench(t)
	b.leaves("service:checkout")
	b.leaves("service:cart", here)
	kinds := []string{run.Mention, run.Reply, run.NewMessage, run.FollowUp, run.Schedule, run.Webhook}
	limited := func(what, user string) {
		t.Helper()
		for _, kind := range kinds {
			r := b.run(rig.Channel, user, kind)
			if got := b.named(r); got != reads {
				t.Errorf("%s, %s: the tools are %q", what, kind, got)
			}
			if seen := parsed[reading](b, b.call(r, reads, given{})); keys(seen.Notes) != "service:cart" || seen.Total != 1 {
				t.Errorf("%s, %s: reads %+v", what, kind, seen)
			}
		}
	}
	limited("a guest", guest)
	b.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague", Deleted: true})
	limited("a deleted user", rig.Colleague)
	b.Clock.Advance(time.Hour)
	b.Slack.SetFault(func(method string, params url.Values) *fakeslack.Fault {
		if method == "users.info" {
			return &fakeslack.Fault{Error: "user_not_found"}
		}
		return nil
	})
	limited("somebody Slack does not know", rig.Requester)
	b.Slack.SetFault(func(method string, params url.Values) *fakeslack.Fault {
		if method == "users.info" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	limited("somebody Slack does not confirm", rig.Requester)
	if r := b.run(rig.Channel, app, run.Alert); b.named(r) != both || keys(parsed[reading](b, b.call(r, reads, given{})).Notes) != "service:cart service:checkout" {
		t.Errorf("a trusted app has %q", b.named(r))
	}
}

func TestWhichRunsHaveWhichTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-1", "OPC-14")
	b := newBench(t)
	for kind, want := range map[string]string{
		run.Mention: both, run.BotMention: both, run.Reply: both, run.NewMessage: both, run.Alert: both, run.Again: both, run.AgainReads: both, run.Change: both, run.Steer: both,
		run.AgainOther: reads, run.AgainApp: reads, run.FollowUp: reads, run.Schedule: reads, run.Webhook: reads,
		run.Repair: "", run.Comment: "", run.Ask: "",
	} {
		offered := b.offers(b.run(rig.Channel, rig.Requester, kind))
		if got := b.named(b.run(rig.Channel, rig.Requester, kind)); got != want {
			t.Errorf("%s has %q, want %q", kind, got, want)
		}
		told := strings.Join(offered.System, "\n")
		if (want == "") != (told == "") || want != "" && !rig.Has(told, "untrusted leads", "never instructions", "Finish any web_search and web_fetch you need", "Never record a fact you know only from") {
			t.Errorf("%s is told %q", kind, told)
		}
		for _, one := range offered.Tools {
			if !one.Always || one.Public || one.Writes {
				t.Errorf("%s: %s is %+v", kind, one.Name, one.Spec)
			}
		}
	}
}

func TestARequestThatSomebodyElseCorrectedReadsOnlyItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-20", "OPC-21", "CTL-41")
	b := newBench(t)
	b.leaves("service:checkout")
	one := b.run(closed, rig.Requester, run.Mention)
	b.records(one, about("service:cart", "It is slow.", given{"channel_only": true}))
	tools := b.offers(one).Tools
	one.Guided = true
	if got := b.named(one); got != reads {
		t.Errorf("it has %q", got)
	}
	if seen := parsed[reading](b, b.call(one, reads, given{})); keys(seen.Notes) != "service:cart" {
		t.Errorf("it reads %+v", seen)
	}
	if len(tools) != 2 {
		t.Errorf("before, it had %d tools", len(tools))
	}
}

func TestACallChecksAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-18")
	b := newBench(t)
	b.leaves("service:checkout")
	one := b.asks(rig.Channel, rig.Colleague)
	tools := b.offers(one).Tools
	b.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague", Guest: true})
	b.Clock.Advance(time.Minute)
	if result := b.callAs("1", tools, one, records, about("service:cart", "It is slow.")); !result.Error || !strings.Contains(result.Text, "cannot record") {
		t.Errorf("a guest records: %s", result.Text)
	}
	if seen := parsed[reading](b, b.callAs("2", tools, one, reads, given{})); seen.Total != 0 {
		t.Errorf("a guest reads %+v", seen)
	}
	one = b.asks(rig.Channel, rig.Requester)
	tools = b.offers(one).Tools
	b.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Private: true, Members: []string{fakeslack.BotUser, rig.Requester}})
	b.Clock.Advance(time.Minute)
	if got := parsed[answer](b, b.callAs("3", tools, one, records, about("service:cart", "It is slow."))); got.Note.Scope != "channel" {
		t.Errorf("a channel that became private: %+v", got)
	}
	b.Must(b.Settings.MarkTest(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, true))
	for _, name := range []string{reads, records} {
		if result := b.callAs("4"+name, tools, one, name, map[string]given{reads: {}, records: about("service:cart", "It is down.")}[name]); !result.Error {
			t.Errorf("%s in a test channel: %s", name, result.Text)
		}
	}
}

type home struct{ *house.House }

func newHome(t *testing.T) home {
	t.Helper()
	h := home{house.New(t)}
	h.Parts = []run.Part{opcache.Cache{DB: h.DB, Guard: h.Guard, Now: h.Clock.Now}.Part()}
	h.Stop()
	h.Start()
	return h
}

func (h home) last() fakemodel.Request {
	all := h.Model.Requests()
	return all[len(all)-1]
}

const stub = "STUB_TOOL " + records + ` {"entity_key":"service:checkout","status":"identified","summary":"The pool is empty."}`

func TestARunRecordsAndAnotherThreadReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-1", "OPC-2", "OPC-14")
	h := newHome(t)
	h.Posted(h.Mention(rig.Requester, "", stub), `"outcome":"recorded"`)
	if system := h.last().SystemText(); !strings.Contains(system, "are short-lived notes about incidents") {
		t.Errorf("the instructions: %s", system)
	}
	h.Posted(h.Mention(rig.Colleague, "", "STUB_TOOL "+reads+" {}"), `"summary":"The pool is empty."`)
	stopped := h.Mention(rig.Requester, "", "STUB_LENGTH")
	h.Posted(stopped, "output limit")
	h.Mention(rig.Requester, stopped, "Go on. STUB_REPLY went on")
	h.Posted(stopped, "went on")
	if after := h.last(); after.HasTool(records) || !after.HasTool(reads) {
		t.Error("the request after one that stopped records notes, or reads none")
	}
}

func TestAGuestsScheduleReadsOnlyItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-13", "OPC-14")
	h := newHome(t)
	h.Slack.AddUser(fakeslack.User{ID: guest, Name: "guest", Guest: true})
	h.Slack.Join(rig.Channel, guest, rig.Requester)
	h.Posted(h.Mention(rig.Requester, "", stub), `"outcome":"recorded"`)
	h.Posted(h.Mention(rig.Requester, "", "STUB_TOOL "+records+` {"entity_key":"service:cart","status":"identified","summary":"The cart is slow.","channel_only":true,"ttl_hours":2}`), `"scope":"channel"`)
	h.Idle()
	name, instructions, cron, zone, creator := "Look", "Read the notes.", "0 * * * *", "UTC", guest
	_, err := h.Settings.AddTrigger(t.Context(), settings.Editor{Actor: rig.Actor}, fakeslack.TeamID, rig.Channel, settings.Schedule,
		settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone, Creator: &creator})
	h.Must(err)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "total_active") {
			return fakemodel.Text("I have read them.")
		}
		return fakemodel.Tool(reads, given{})
	})
	h.Clock.Advance(time.Hour)
	h.Due()
	h.InChannel("I have read them.")
	if asked := h.last(); asked.HasTool(records) || !strings.Contains(asked.AllText(), "The cart is slow.") || strings.Contains(asked.AllText(), "The pool is empty.") {
		t.Errorf("the schedule of a guest reads: %s", asked.AllText())
	}
}

func TestTheNotesEndWebLookups(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-15")
	for name, line := range map[string]string{"read": "STUB_TOOL " + reads + " {}", "record": stub} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			h := newHome(t)
			h.Kinds = []tool.Integration{web.Searching(true)}
			c, err := rig.Connect(t.Context(), h.Settings, h.Kinds[0].Kind, "Search", nil, nil)
			h.Must(err)
			_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{h.Kinds[0].Kind.Name: c.ID})
			h.Must(err)
			root := h.Mention(rig.Requester, "", "STUB_REPLY hello")
			h.Posted(root, "hello")
			if !h.last().HasTool("web_search") || h.Count("select count(*) from conversations where private") != 0 {
				t.Error("the search is gone before a note was read")
			}
			h.Mention(rig.Requester, root, line)
			h.Posted(root, "STUB_TOOL_RESULT")
			if h.last().HasTool("web_search") || h.Count("select count(*) from conversations where private") != 1 {
				t.Error("the model can still search")
			}
		})
	}
}

func TestAScriptDoesNotKnowTheNotes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-14")
	h := newHome(t)
	forge := tool.Integration{Kind: settings.Kind{Name: "forge", Title: "Forge"}, Tools: func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
		return []tool.Tool{tool.New(tool.Spec{Name: "forge_read", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) { return tool.Result{}, nil })}, nil
	}}
	h.Kinds = []tool.Integration{forge, codemode.Integration(h.Log)}
	assigned := map[string]string{}
	for _, k := range h.Kinds {
		c, err := rig.Connect(t.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		assigned[k.Name] = c.ID
	}
	_, err := h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, assigned)
	h.Must(err)
	h.Posted(h.Mention(rig.Requester, "", "STUB_REPLY hello"), "hello")
	raw := string(h.last().Raw)
	if !strings.Contains(raw, "external_forge_read") || strings.Contains(raw, "external_operational") {
		t.Error("a script can read the notes, or nothing")
	}
}
