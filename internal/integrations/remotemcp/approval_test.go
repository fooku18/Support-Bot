package remotemcp_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemcp"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/codemode"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	statement = "SELECT *\nFROM `events`  -- a <b> & ```c```\nWHERE day = 1"
	wants     = `{"error":"confirmation_required","estimated_bytes":1234567890,"message":"This reads much."}`
)

type home struct {
	*house.House
	server *fakemcp.Server
	docs   settings.Connection
}

func newHome(t *testing.T) *home {
	t.Helper()
	h := &home{House: house.New(t), server: fakemcp.New(token, offers("run_query", reads, query), offers("read_page", reads, plain))}
	h.server.Answer = func(c fakemcp.Call) fakemcp.Answer {
		if c.Tool == "run_query" && c.Arguments["confirmed"] != true {
			return fakemcp.Text(wants)
		}
		return fakemcp.Text(c.Tool + " answered 42")
	}
	h.Tools = func(run.Run) []tool.Tool { return nil }
	h.Kinds = []tool.Integration{remotemcp.Integration(h.Settings, fakehost.New(t, h.server), h.Log), codemode.Integration(h.Log)}
	h.docs = h.assign(h.Kinds[0].Kind, given(), settings.Credential{"token": token})
	h.assign(h.Kinds[1].Kind, nil, nil)
	h.Must((&tool.Toolbox{Settings: h.Settings, Kinds: h.Kinds, Log: h.Log}).Check(t.Context(), h.docs))
	permit(h.Rig, h.docs, false, "run_query", "read_page")
	return h
}

func (h *home) assign(kind settings.Kind, with map[string]any, credential settings.Credential) settings.Connection {
	h.T.Helper()
	c, err := rig.Connect(h.T.Context(), h.Settings, kind, "Docs", with, credential)
	h.Must(err)
	if kind.Name == settings.Remote {
		h.Must(rig.GiveServers(h.T.Context(), h.Settings, rig.Channel, c.ID))
		return c
	}
	_, err = h.Settings.Assign(h.T.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{kind.Name: c.ID})
	h.Must(err)
	return c
}

func calling(arguments map[string]any) string {
	raw, _ := json.Marshal(map[string]any{"server": "docs", "tool": "run_query", "arguments": arguments})
	return "Count them.\nSTUB_TOOL mcp_call " + strings.NewReplacer(`\u003c`, "<", `\u003e`, ">", `\u0026`, "&").Replace(string(raw))
}

func (h *home) carded(arguments map[string]any) (root string, card fakeslack.Message) {
	h.T.Helper()
	root = h.Mention(rig.Requester, "", calling(arguments))
	return root, h.Posted(root, "Run this call? The server says that it is expensive")
}

func (h *home) press(user string, m fakeslack.Message, label string) {
	h.T.Helper()
	for _, b := range m.Buttons() {
		if b.Text == label {
			h.Slack.Click(user, rig.Channel, m.TS, b)
			return
		}
	}
	h.T.Fatalf("no button %s: %s", label, m.Plain())
}

func (h *home) confirmed() (out []fakemcp.Call) {
	for _, c := range h.server.Calls() {
		if c.Arguments["confirmed"] != nil {
			out = append(out, c)
		}
	}
	return out
}

func (h *home) counted() int {
	return h.Count("select coalesce(sum(calls), 0)::int from mcp_calls")
}

func TestTheRequesterRunsAnExpensiveCall(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-25", "MCP-26", "MCP-31")
	h := newHome(t)
	root, card := h.carded(map[string]any{"sql": statement, "limit": 10, "note": "hidden\u200bspace", "who": "<!here>"})
	for _, want := range []string{
		"```\nServer: Docs (docs)\nTool: run_query\n```",
		"```\nestimated_bytes: 1234567890 (1.23 GB)\nmessage: This reads much.\n```",
		"Argument `sql`, as text:\n````\n" + statement + "\n````",
		"All other arguments, as JSON:\n```\n{\n  \"limit\": 10,\n  \"note\": \"hidden\\u200bspace\",\n  \"who\": \"\\u003c!here>\"\n}\n```",
	} {
		if !strings.Contains(card.Plain(), want) {
			t.Errorf("the card lacks %q:\n%s", want, card.Plain())
		}
	}
	if b := card.Buttons(); len(b) != 2 || b[0].Text != "Run" || b[1].Text != "Cancel" {
		t.Errorf("buttons: %v", b)
	}
	if n := h.counted(); n != 0 || len(h.confirmed()) != 0 {
		t.Fatalf("before the click %d calls count, %v were confirmed", n, h.confirmed())
	}
	h.press(rig.Colleague, card, "Run")
	h.Told(rig.Colleague, "Only the person who asked can answer this question.")
	h.press(rig.Requester, card, "Run")
	h.Posted(root, "STUB_TOOL_RESULT run_query answered 42")
	h.press(rig.Requester, card, "Run")
	h.Idle()
	sent := h.confirmed()
	if len(sent) != 1 || sent[0].Arguments["sql"] != statement || sent[0].Arguments["note"] != "hidden\u200bspace" || sent[0].Arguments["who"] != "<!here>" || fmt.Sprint(sent[0].Arguments["limit"]) != "10" || sent[0].Arguments["confirmed"] != true {
		t.Errorf("sent: %v", sent)
	}
	if n := h.counted(); n != 1 {
		t.Errorf("%d calls count, want 1", n)
	}
	log := h.Logged()
	for _, outcome := range []string{"prepared", "completed"} {
		if strings.Count(log, `msg="mcp approval" outcome=`+outcome+" ") != 1 {
			t.Errorf("no single line for %s: %s", outcome, log)
		}
	}
	if strings.Contains(log, "FROM `events`") {
		t.Error("the log holds the query")
	}
}

func TestACharacterTheDatabaseRefusesReachesTheCard(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-25", "MCP-26")
	h := newHome(t)
	root, card := h.carded(map[string]any{"sql": "SELECT 1", "note": "a\x00b"})
	if !strings.Contains(card.Plain(), `"note": "a\u0000b"`) {
		t.Errorf("the card: %s", card.Plain())
	}
	h.press(rig.Requester, card, "Run")
	h.Posted(root, "STUB_TOOL_RESULT run_query answered 42")
	h.Idle()
	if sent := h.confirmed(); len(sent) != 1 || sent[0].Arguments["note"] != "a\x00b" {
		t.Errorf("sent: %v", sent)
	}
	if n := len(h.server.Calls()); n != 2 {
		t.Errorf("%d calls for one question and one click", n)
	}
}

func TestNothingRunsWithoutTheClick(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-26", "REP-6")
	h := newHome(t)
	const declined = "The call was not run: the requester did not press Run."
	root, card := h.carded(map[string]any{"sql": "SELECT 1"})
	h.Say(rig.Requester, root, "<@"+rig.Colleague+"> is this fine?")
	h.Idle()
	if h.Count("select count(*) from questions where answer is not null") != 0 {
		t.Error("a word to a colleague answers the card")
	}
	h.Say(rig.Requester, root, "Run")
	h.Posted(root, declined, "The answer (untrusted text): Run")
	h.press(rig.Requester, card, "Run")
	root, card = h.carded(map[string]any{"sql": "SELECT 1"})
	h.press(rig.Requester, card, "Cancel")
	h.Posted(root, declined)
	h.Idle()
	if got := h.confirmed(); len(got) != 0 {
		t.Errorf("sent: %v", got)
	}
}

func TestWhatChangedSinceTheCardStopsTheCall(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-27", "MCP-32")
	h := newHome(t)
	none := 0
	box := &tool.Toolbox{Settings: h.Settings, Kinds: h.Kinds, Log: h.Log}
	for name, c := range map[string]struct {
		change, undo func()
		want         string
	}{
		"the permission": {func() { permit(h.Rig, h.docs, false, "read_page") }, func() { permit(h.Rig, h.docs, false, "run_query", "read_page") }, "permissions or tools changed after the card was shown"},
		"the mode":       {func() { permit(h.Rig, h.docs, true) }, func() { permit(h.Rig, h.docs, false, "run_query", "read_page") }, "permissions or tools changed after the card was shown"},
		"the limit": {func() {
			h.Must(h.Settings.SetLimit(t.Context(), rig.Actor, fakeslack.TeamID, h.docs.ID, "", "run_query", &none))
		}, func() {
			h.Must(h.Settings.SetLimit(t.Context(), rig.Actor, fakeslack.TeamID, h.docs.ID, "", "run_query", nil))
		}, "An administrator blocked this tool for the workspace"},
		"the tool": {func() {
			h.server.SetTools(offers("run_query", reads, json.RawMessage(strings.Replace(string(query), `"string","enum"`, `"string","maxLength":9,"enum"`, 1))), offers("read_page", reads, plain))
			h.Must(box.Check(t.Context(), h.docs))
		}, func() {
			h.server.SetTools(offers("run_query", reads, query), offers("read_page", reads, plain))
			h.Must(box.Check(t.Context(), h.docs))
		}, "permissions or tools changed after the card was shown"},
		"the server": {func() {
			h.Must(rig.GiveServers(t.Context(), h.Settings, rig.Channel))
		}, func() {
			h.Must(rig.GiveServers(t.Context(), h.Settings, rig.Channel, h.docs.ID))
		}, `no tool named "mcp_call" here now`},
	} {
		root, card := h.carded(map[string]any{"sql": "SELECT 1"})
		c.change()
		h.press(rig.Requester, card, "Run")
		h.Posted(root, c.want)
		h.Idle()
		if got := h.confirmed(); len(got) != 0 {
			t.Fatalf("%s: sent %v", name, got)
		}
		c.undo()
	}
}

func TestWhoeverCannotBeAskedReadsTheAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-23", "MCP-28")
	h := newHome(t)
	const nobody = "nobody can be asked to confirm it here"
	h.server.SetTools(offers("run_query", reads, query), offers("read_page", reads, plain), offers("estimate", reads, query))
	h.server.Answer = func(c fakemcp.Call) fakemcp.Answer {
		if c.Tool == "read_page" {
			return fakemcp.Text("a page")
		}
		return fakemcp.Text(wants)
	}
	h.Must((&tool.Toolbox{Settings: h.Settings, Kinds: h.Kinds, Log: h.Log}).Check(t.Context(), h.docs))
	script := func(name string) string {
		raw, _ := json.Marshal(map[string]string{"code": `return await external_mcp_call({server: "docs", tool: "` + name + `", arguments: {}})`})
		return "Look.\nSTUB_TOOL execute_typescript " + strings.ReplaceAll(string(raw), `\u003e`, ">")
	}
	h.Posted(h.Mention(rig.Requester, "", script("run_query")), "This tool cannot run in Code Mode; call it directly with mcp_call")
	h.Posted(h.Mention(rig.Requester, "", script("read_page")), "a page")

	ask := calling(map[string]any{"sql": "SELECT 1"})
	h.Tools = func(run.Run) []tool.Tool { return h.Timer.Tools() }
	later, _ := json.Marshal(map[string]string{"at": h.Clock.Now().Add(time.Hour).UTC().Format(time.RFC3339), "instruction": ask})
	root := h.Mention(rig.Requester, "", "STUB_TOOL schedule_followup "+string(later))
	h.Posted(root, "scheduled")
	h.Idle()
	h.Clock.Advance(time.Hour + time.Second)
	h.Due()
	h.Posted(root, "confirmation_required", nobody)

	permit(h.Rig, h.docs, true)
	h.Posted(h.Mention(rig.Requester, "", strings.Replace(ask, "run_query", "estimate", 1)), "confirmation_required", nobody)
	h.Idle()
	if len(h.confirmed()) != 0 || h.Count("select count(*) from questions") != 0 {
		t.Errorf("somebody was asked, or it was confirmed: %v", h.confirmed())
	}
}

func TestAColleaguesTryAsksNobody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-28", "FBK-11")
	h := newHome(t)
	root, card := h.carded(map[string]any{"sql": "SELECT 1"})
	h.press(rig.Requester, card, "Cancel")
	answer := h.Posted(root, "The call was not run")
	h.Idle()
	h.press(rig.Colleague, answer, "Not helpful")
	rig.Eventually(t, "the form", func() bool { return len(h.Slack.Views()) == 1 })
	form := h.Slack.Views()[0]
	h.Slack.Submit(rig.Colleague, form.View, form.State().Pick("reason", settings.Reasons[0].Key))(10 * time.Second)
	offer := h.Told(rig.Colleague, "Want me to try again?")
	h.Slack.Click(rig.Colleague, rig.Channel, offer.TS, offer.Buttons()[0])
	h.Posted(root, "confirmation_required", "nobody can be asked to confirm it here")
	if n := h.Count("select count(*) from questions"); n != 1 {
		t.Errorf("%d questions for one card", n)
	}
}

func TestACallWithAnUnknownEndIsNotRepeated(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-29")
	h := newHome(t)
	status := 0
	h.server.Answer = func(c fakemcp.Call) fakemcp.Answer {
		if c.Arguments["confirmed"] != true {
			return fakemcp.Text(wants)
		}
		return fakemcp.Answer{Status: status, Message: "broken"}
	}
	for _, one := range []struct {
		status int
		want   string
	}{
		{502, "The outcome of the approved call is unknown"},
		{400, "The outcome of the approved call is unknown"},
		{403, "The call was not run: "},
	} {
		before := len(h.confirmed())
		status = one.status
		root, card := h.carded(map[string]any{"sql": "SELECT 1"})
		h.press(rig.Requester, card, "Run")
		h.Posted(root, one.want)
		h.Idle()
		if got := h.confirmed(); len(got) != before+1 {
			t.Errorf("%d: sent %d times", one.status, len(got)-before)
		}
	}

	sent := len(h.confirmed())
	root, card := h.carded(map[string]any{"sql": "SELECT 2"})
	h.Idle()
	h.Must(h.DB.QueryRow(t.Context(), "insert into effects (key, state) select 'tool:' || run_id || ':' || call_id, 'started' from questions where message_ts = $1 returning state", card.TS).Scan(new(string)))
	h.press(rig.Requester, card, "Run")
	h.Posted(root, "The outcome of the approved call is unknown")
	h.Idle()
	if got := h.confirmed(); len(got) != sent {
		t.Errorf("a call that began before a crash is sent again: %v", got)
	}
}

func TestACardThatDoesNotFitIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MCP-41")
	h := newHome(t)
	root := h.Mention(rig.Requester, "", calling(map[string]any{"sql": strings.Repeat("SELECT 1; ", 800)}))
	h.Posted(root, "it does not fit on the approval card, which takes about 8,000 characters. Write a shorter query")
	root = h.Mention(rig.Requester, "", calling(map[string]any{"sql": "password=synthetic-" + "hunter2-value"}))
	h.Posted(root, "it holds something that looks like a credential")
	if len(h.confirmed()) != 0 {
		t.Errorf("confirmed: %v", h.confirmed())
	}
}
