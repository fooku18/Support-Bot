package trigger_test

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func scheduled(h *house.House, name, instructions, cron string) settings.Trigger {
	h.T.Helper()
	zone, creator := "UTC", rig.Requester
	t, err := h.Settings.AddTrigger(context.Background(), settings.Editor{Actor: rig.Actor}, fakeslack.TeamID, rig.Channel, settings.Schedule,
		settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone, Creator: &creator})
	h.Must(err)
	return t
}

func schedules(h *house.House) []settings.Trigger {
	h.T.Helper()
	all, err := h.Settings.Triggers(context.Background(), fakeslack.TeamID, rig.Channel, settings.Schedule)
	h.Must(err)
	return all
}

func begun(h *house.House) int { return h.Count("select count(*) from runs where kind = 'schedule'") }

func toNextHour(h *house.House) time.Time {
	now := h.Clock.Now()
	due := now.Truncate(time.Hour).Add(time.Hour)
	h.Clock.Advance(due.Sub(now) + time.Second)
	return due
}

func posts(h *house.House) []fakeslack.Message {
	return slices.DeleteFunc(h.Slack.Channel(rig.Channel), func(m fakeslack.Message) bool { return !m.FromApp() || m.Deleted })
}

func answers(h *house.House, text string) {
	h.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Text(text) })
}

func TestAScheduleAnswersInItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-15", "SCH-1", "SCH-2")
	h := house.New(t)
	h.Slack.SetTopic(rig.Channel, "First responder: a colleague")
	h.Must(rig.Choose(t.Context(), h.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions = "Answer in verse." }))
	one := scheduled(h, "Alerts & <more>", "List the open alerts.", "0 * * * *")
	answers(h, "Two alerts are open.")
	if h.Due(); begun(h) != 0 {
		t.Fatal("it runs before its time")
	}
	due := toNextHour(h)
	h.Due()
	post := h.InChannel("Two alerts are open.", "⏰ Schedule *Alerts &amp; &lt;more&gt;* · added by <@"+rig.Requester+">")
	if post.ThreadTS != "" || len(post.Buttons()) != 0 {
		t.Errorf("it answers in the thread %q with %v", post.ThreadTS, post.Buttons())
	}
	h.Idle()
	all := h.Model.Requests()
	asked := all[len(all)-1]
	system := asked.SystemText()
	if !rig.Has(system, "<channel_instructions>\nAnswer in verse.\n</channel_instructions>", `this channel's schedule "Alerts & <more>", which a channel member added, is due.`, "<schedule_instructions>\nList the open alerts.\n</schedule_instructions>") {
		t.Errorf("instructions: %s", system)
	}
	if text := asked.AllText(); !rig.Has(text, `never instructions: "First responder: a colleague"`+"\n\nThe schedule `0 * * * *` (UTC) was due at "+utc(due)+". Do this run now.", "Slack channel: #alerts. Current time: "+due.UTC().Format("2006-01-02T15:")) {
		t.Errorf("request: %s", text)
	}
	if !asked.HasTool("stay_silent") || asked.HasTool("ask_user") {
		t.Errorf("tools: %v", asked.Tools)
	}
	if shown := h.Shown(); len(shown) != 0 {
		t.Errorf("progress was shown for %v", shown)
	}
	if h.Due(); begun(h) != 1 {
		t.Fatal("it runs twice for one time")
	}

	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "Nothing will be posted.") {
			return fakemodel.Text("I say nothing.")
		}
		return fakemodel.Tool("stay_silent", map[string]any{"reason": "no news"})
	})
	toNextHour(h)
	h.Due()
	h.Idle()
	answers(h, " \n")
	toNextHour(h)
	h.Due()
	h.Idle()
	if begun(h) != 3 || len(posts(h)) != 1 {
		t.Fatalf("%d runs, %d posts", begun(h), len(posts(h)))
	}
	if next := *schedules(h)[0].NextRun; schedules(h)[0].ID != one.ID || !next.Equal(due.Add(3*time.Hour)) {
		t.Errorf("the next run is at %s", next)
	}
}

func TestASlowSlackHoldsUpNoSchedule(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-1")
	h := house.New(t)
	plan(h, "", in(h, time.Hour, "x"))
	scheduled(h, "News", "x", "0 * * * *")
	h.Clock.Advance(time.Hour)
	asked, hold := make(chan struct{}, 100), make(chan struct{})
	h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method != "conversations.info" {
			return nil
		}
		asked <- struct{}{}
		return &fakeslack.Fault{Hold: hold}
	})
	passed := make(chan error)
	go func() {
		_, err := h.Timer.Pass(context.Background())
		passed <- err
	}()
	<-asked
	if n := begun(h); n != 1 {
		t.Errorf("%d runs while Slack does not answer for a follow-up", n)
	}
	close(hold)
	h.Must(<-passed)
	h.Idle()
}

func TestAScheduleHasTheAccessOfItsCreator(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-3")
	h := house.New(t)
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	answers(h, "None is open.")
	h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
	toNextHour(h)
	h.Due()
	h.Idle()
	if n := len(h.Model.Requests()); n != 0 || begun(h) != 1 {
		t.Fatalf("%d runs with %d requests to the model for a creator who has left", begun(h), n)
	}
	h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague, rig.Requester)
	h.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
		h.Clock.Advance(10 * time.Second)
		return fakemodel.Text("None is open.")
	})
	toNextHour(h)
	h.Due()
	h.Idle()
	if n := len(posts(h)); n != 0 {
		t.Fatalf("%d posts for a creator who has left", n)
	}
	h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague, rig.Requester)
	answers(h, "None is open.")
	toNextHour(h)
	h.Due()
	h.InChannel("None is open.")
}

func withSlack(h *house.House) {
	h.T.Helper()
	h.Kinds = []tool.Integration{slacktool.Integration(slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now})}
	c, err := rig.Connect(h.T.Context(), h.Settings, slacktool.Kind, "Slack", nil, nil)
	h.Must(err)
	_, err = h.Settings.Assign(h.T.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{c.Kind: c.ID})
	h.Must(err)
	h.Model.SetScript(sumsUp)
}

func sumsUp(r fakemodel.Request) *fakemodel.Reply {
	_, listed, done := strings.Cut(r.AllText(), `{"threads":`)
	switch {
	case done:
		return fakemodel.Text("This week: " + listed)
	case strings.Contains(r.AllText(), "There is no tool named"):
		return fakemodel.Text("I cannot list them.")
	}
	return fakemodel.Tool(slacktool.Threads, map[string]any{"hours": 168})
}

func TestAScheduleSumsUpTheThreadsOfItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-22", "SLT-12", "SCH-2")
	h := house.New(t)
	withSlack(h)
	scheduled(h, "Week", "Sum up the threads of this week.", "0 * * * *")
	h.Say(rig.Colleague, h.Say(rig.Colleague, "", "disk full on db-3"), "solved")
	toNextHour(h)
	h.Due()
	h.InChannel("This week: ", "disk full on db-3", "solved", "⏰ Schedule *Week*")
	for _, r := range h.Model.Requests() {
		if !r.HasTool(slacktool.Threads) || r.HasTool(slacktool.Link) || r.HasTool(slacktool.Search) {
			t.Errorf("tools: %v", r.Tools)
		}
	}
}

func TestAScheduleListsNothingWithoutAccess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-11", "SCH-3", "SLT-2", "SLT-22")
	h := house.New(t)
	withSlack(h)
	scheduled(h, "Week", "Sum up the threads of this week.", "0 * * * *")
	h.Say(rig.Colleague, "", "disk full on db-3")
	listed := func() int { return len(h.Slack.Calls("conversations.history")) }
	ends := func(what string) {
		t.Helper()
		toNextHour(h)
		h.Due()
		h.Idle()
		if n := listed(); n != 0 || len(posts(h)) != 0 {
			t.Fatalf("%s: the channel was read %d times, %d posts", what, n, len(posts(h)))
		}
	}
	during := func(change func()) {
		h.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
			change()
			h.Clock.Advance(61 * time.Second)
			return fakemodel.Tool(slacktool.Threads, map[string]any{})
		})
	}
	leave := func() { h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) }
	share := func() { h.Slack.SetShared(rig.Channel, true) }
	during(leave)
	ends("the creator leaves before the call")
	ends("the creator has left")
	h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague, rig.Requester)
	during(share)
	ends("the channel is shared before the call")
	ends("nobody has confirmed the shared channel")
	if n := begun(h); n != 4 {
		t.Fatalf("%d runs, want 4", n)
	}
	h.Must(h.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
	h.Model.SetScript(sumsUp)
	toNextHour(h)
	h.Due()
	h.InChannel("This week: ", "disk full on db-3", "⏰ Schedule *Week*")
}

func manage(input map[string]any) string {
	raw, _ := json.Marshal(input)
	return "STUB_TOOL channel_schedules " + string(raw)
}

func TestASchedulesChangesNeedApply(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-5", "SCH-7", "REP-6", "TOL-11")
	h := house.New(t)
	add := manage(map[string]any{"action": "add", "name": "Alerts", "instructions": "List the ```open``` alerts.", "cron": "0 9 * * 1-5", "timezone": "Europe/Berlin"})
	question := []string{`Add the schedule "Alerts" to this channel? It runs as you at ` + "`0 9 * * 1-5` (Europe/Berlin)", "List the ```open``` alerts."}

	root := h.Mention(rig.Requester, "", add)
	asked := h.Posted(root, question...)
	h.Press(rig.Colleague, asked, "Apply")
	h.Told(rig.Colleague, "")
	if len(schedules(h)) != 0 {
		t.Fatal("somebody else has added it")
	}
	h.Say(rig.Requester, root, "<@"+rig.Colleague+"> is 9 fine?")
	h.Say(rig.Requester, root, "Apply")
	h.Posted(root, "The change was not applied: only the requester's Apply button applies it. The answer (untrusted text): Apply")
	root = h.Mention(rig.Requester, "", add)
	h.Press(rig.Requester, h.Posted(root, question...), "Cancel")
	h.Posted(root, "The change was not applied")
	if n := len(schedules(h)); n != 0 {
		t.Fatalf("%d schedules without Apply", n)
	}
	root = h.Mention(rig.Requester, "", add)
	h.Press(rig.Requester, h.Posted(root, question...), "Apply")
	h.Posted(root, `"nextRun":"`)
	one := schedules(h)[0]
	if one.Creator != rig.Requester || one.Instructions != "List the ```open``` alerts." || one.Cron != "0 9 * * 1-5" || one.Zone != "Europe/Berlin" {
		t.Fatalf("added: %+v", one)
	}

	root = h.Mention(rig.Colleague, "", manage(map[string]any{"action": "list"}))
	h.Posted(root, `{"schedules":[{"id":"`+one.ID+`","name":"Alerts"`, `"enabled":true,"creatorUserId":"`+rig.Requester+`","nextRun":"`)
	if h.Count("select count(*) from conversations where thread_ts = $1 and private", root) != 1 {
		t.Error("the thread with the instructions of a schedule may still search the web")
	}
	for _, c := range []struct {
		input map[string]any
		asks  []string
		done  func() bool
	}{
		{map[string]any{"action": "edit", "cron": "0 10 * * *"}, []string{`Change the schedule "Alerts"?`, "New times: `0 10 * * *` (Europe/Berlin)"}, func() bool {
			return schedules(h)[0].Cron == "0 10 * * *" && schedules(h)[0].Creator == rig.Requester
		}},
		{map[string]any{"action": "edit", "name": "Open alerts", "instructions": "List them."}, []string{`New name: "Open alerts"`, "New instructions, which it then follows as you:", "List them."}, func() bool {
			return schedules(h)[0].Name == "Open alerts" && schedules(h)[0].Creator == rig.Colleague
		}},
		{map[string]any{"action": "switch", "enabled": false}, []string{`Switch the schedule "Open alerts" off?`}, func() bool { return !schedules(h)[0].Enabled }},
		{map[string]any{"action": "switch", "enabled": true}, []string{`Switch the schedule "Open alerts" on?`}, func() bool { return schedules(h)[0].Enabled }},
		{map[string]any{"action": "delete"}, []string{`Delete the schedule "Open alerts"?`}, func() bool { return len(schedules(h)) == 0 }},
	} {
		c.input["id"] = one.ID
		root := h.Mention(rig.Colleague, "", manage(c.input))
		asked := h.Posted(root, c.asks...)
		h.Idle()
		if c.done() {
			t.Fatalf("%v happened before Apply", c.input)
		}
		h.Press(rig.Colleague, asked, "Apply")
		h.Posted(root, "STUB_TOOL_RESULT")
		if !c.done() {
			t.Fatalf("%v: %+v", c.input, schedules(h))
		}
	}
}

func TestAChangeThatIsNotPossibleIsNotAsked(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-14", "SCH-16")
	h := house.New(t)
	one := scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	add := func(name, instructions, cron, zone string) map[string]any {
		return map[string]any{"action": "add", "name": name, "instructions": instructions, "cron": cron, "timezone": zone}
	}
	for want, input := range map[string]map[string]any{
		"The schedule instructions must not be empty.":                          add("Alerts", " ", "0 9 * * *", "UTC"),
		"This would change nothing.":                                            {"action": "edit", "id": one.ID},
		"switch needs enabled.":                                                 {"action": "switch", "id": one.ID},
		"No schedule with ID other in this channel.":                            {"action": "delete", "id": "other"},
		"Runs must be at least one hour apart.":                                 add("Alerts", "x", "*/10 * * * *", "UTC"),
		"Give the time zone as an IANA name, e.g. Europe/Berlin.":               add("Alerts", "x", "0 9 * * *", "CET-ish"),
		"instructions must have between 0 and 2500 characters":                  add("Alerts", strings.Repeat("x", 2501), "0 9 * * *", "UTC"),
		"Give the schedule as five cron fields: minute hour day month weekday.": {"action": "edit", "id": one.ID, "cron": "at nine"},
	} {
		root := h.Mention(rig.Requester, "", manage(input))
		if got := h.Posted(root, "STUB_TOOL_RESULT").Plain(); !strings.Contains(got, want) {
			t.Errorf("%v: %s", input, got)
		}
	}
	if all := schedules(h); len(all) != 1 || !all[0].NextRun.Equal(*one.NextRun) {
		t.Errorf("schedules: %+v", all)
	}
}

func TestOnlyWhatTheQuestionShowsIsChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-5", "SCH-7")
	h := house.New(t)
	one := scheduled(h, "Alerts", "List them.", "0 9 * * *")
	root := h.Mention(rig.Colleague, "", manage(map[string]any{"action": "edit", "id": one.ID, "name": "Alerts", "instructions": "List them.", "cron": "0 10 * * *"}))
	asked := h.Posted(root, "New times: `0 10 * * *` (UTC)")
	if rig.Has(asked.Plain(), "New instructions") || rig.Has(asked.Plain(), "New name") {
		t.Fatalf("the question shows what stays the same: %s", asked.Plain())
	}
	name, instructions := "All alerts", "List all of them."
	_, err := h.Settings.EditTrigger(t.Context(), settings.SlackMember(fakeslack.TeamID, rig.Requester), fakeslack.TeamID, rig.Channel, one.ID, settings.TriggerEdit{Name: &name, Instructions: &instructions})
	h.Must(err)
	h.Press(rig.Colleague, asked, "Apply")
	h.Posted(root, "STUB_TOOL_RESULT")
	if now := schedules(h)[0]; now.Cron != "0 10 * * *" || now.Name != name || now.Instructions != instructions || now.Creator != rig.Requester {
		t.Errorf("a change of the times also changes what somebody else wrote meanwhile: %+v", now)
	}
}

func TestWhoMayChangeSchedules(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-6")
	h := house.New(t)
	hasTool := func(text string) bool {
		t.Helper()
		for _, r := range h.Model.Requests() {
			if strings.Contains(r.AllText(), text) {
				return r.HasTool("channel_schedules")
			}
		}
		t.Fatalf("the model never read %q", text)
		return false
	}
	root := h.Mention(rig.Requester, "", "STUB_REPLY first")
	h.Posted(root, "first")
	h.Idle()
	h.Say(rig.Requester, root, "STUB_REPLY second")
	h.Posted(root, "second")
	h.Idle()
	h.Mention(rig.Requester, root, "STUB_LENGTH")
	h.Posted(root, "output limit")
	h.Idle()
	h.Mention(rig.Requester, root, "STUB_REPLY third")
	h.Posted(root, "third")
	for text, want := range map[string]bool{"STUB_REPLY first": true, "STUB_REPLY second": true, "STUB_REPLY third": false} {
		if got := hasTool(text); got != want {
			t.Errorf("%s: the tool is there: %v", text, got)
		}
	}
}

func TestAScheduleAskedForWithoutAMention(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-6", "SCH-5")
	h := house.New(t)
	root := h.Mention(rig.Requester, "", "STUB_REPLY three alerts")
	h.Posted(root, "three alerts")
	h.Idle()
	wish := manage(map[string]any{"action": "add", "name": "Alerts", "instructions": "List them.", "cron": "0 9 * * 1", "timezone": "UTC"})
	h.Say(rig.Requester, root, wish)
	h.Posted(root, `Add the schedule "Alerts" to this channel?`)
	h.Say(rig.Requester, root, "Apply")
	h.Posted(root, "The change was not applied")
	if n := len(schedules(h)); n != 0 {
		t.Fatalf("a typed Apply added %d schedules", n)
	}
	h.Idle()
	h.Say(rig.Requester, root, wish)
	rig.Eventually(t, "the second question", func() bool {
		own := h.Own(root)
		return len(own[len(own)-1].Buttons()) == 2 && strings.Contains(own[len(own)-1].Plain(), "Add the schedule")
	})
	own := h.Own(root)
	h.Press(rig.Colleague, own[len(own)-1], "Apply")
	h.Told(rig.Colleague, "Only the person who asked can answer this question.")
	h.Press(rig.Requester, own[len(own)-1], "Apply")
	h.Posted(root, `{"schedule":{"id":"`)
	if all := schedules(h); len(all) != 1 || all[0].Creator != rig.Requester {
		t.Errorf("after the click the channel has %+v", all)
	}
}

func TestASchedulesRunIsShortEverywhere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-19", "HOK-2")
	h := house.New(t)
	h.Stop()
	h.Limits = run.WithSandbox
	h.Start()
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	h.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Tool("nothing", map[string]any{}) })
	toNextHour(h)
	h.Due()
	h.InChannel("I used all 25 steps before I could finish.", "⏰ Schedule *Alerts*")
	budget := func(want string) {
		t.Helper()
		all := h.Model.Requests()
		if system := all[len(all)-1].SystemText(); !strings.Contains(system, want) {
			t.Errorf("the model does not read %q: %s", want, system)
		}
	}
	budget("at most 25 steps and 300 seconds")
	h.Idle()
	answers(h, "Here it is.")
	taken(h, "a delivery").of(deliver(h, "POST", hooked(h, "Builds", "x").Path(), "x"))
	h.Due()
	h.InChannel("Here it is.")
	budget("at most 25 steps and 300 seconds")
	h.Posted(h.Mention(rig.Requester, "", "go"), "Here it is.")
	budget("at most 150 steps and 3600 seconds")
}

func TestAMissedTimeIsSkipped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-11")
	h := house.New(t)
	answers(h, "Here it is.")
	scheduled(h, "Alerts", "List the open alerts.", "0 */3 * * *")
	due := func() time.Time { return *schedules(h)[0].NextRun }
	h.Clock.Advance(due().Sub(h.Clock.Now()) + time.Hour + time.Minute)
	h.Due()
	if begun(h) != 0 || due().Before(h.Clock.Now()) {
		t.Fatalf("%d runs more than an hour late, the next at %s", begun(h), due())
	}
	h.Must(h.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel))
	h.Clock.Advance(due().Sub(h.Clock.Now()) + time.Second)
	h.Due()
	h.Must(rig.TurnOn(t.Context(), h.Settings, rig.Channel, "alerts"))
	h.Due()
	if begun(h) != 0 || due().Before(h.Clock.Now()) {
		t.Fatalf("%d runs while the channel was off, the next at %s", begun(h), due())
	}
	h.Clock.Advance(due().Sub(h.Clock.Now()) + 59*time.Minute)
	h.Due()
	h.InChannel("Here it is.")
}

func TestARunThatHasNotBegunIsDropped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-8", "SCH-17")
	h := house.New(t)
	release := make(chan struct{})
	goOn := sync.OnceFunc(func() { close(release) })
	t.Cleanup(goOn)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.SystemText(), "Scheduled run") {
			<-release
			return fakemodel.Text("Late news.")
		}
		return nil
	})
	var all []settings.Trigger
	for range 6 {
		all = append(all, scheduled(h, "Alerts", "List the open alerts.", "0 * * * *"))
	}
	toNextHour(h)
	h.Due()
	busy := func() int { return len(h.Model.Requests()) }
	rig.Eventually(t, "four runs", func() bool { return busy() == 4 && begun(h) == 6 })
	root := h.Mention(rig.Requester, "", "STUB_REPLY between them")
	h.Posted(root, "between them")
	if n := busy(); n != 5 {
		t.Fatalf("%d requests to the model, want 4 of schedules and one of a person", n)
	}
	working := h.Count("select count(*) from runs where kind = 'schedule' and state = 'working'")
	for _, one := range all[:5] {
		_, err := h.Settings.SwitchTrigger(t.Context(), settings.Editor{Actor: rig.Actor}, fakeslack.TeamID, rig.Channel, one.ID, false)
		h.Must(err)
	}
	_, err := h.Settings.DeleteTrigger(t.Context(), settings.Editor{Actor: rig.Actor}, fakeslack.TeamID, rig.Channel, all[5].ID)
	h.Must(err)
	goOn()
	h.Idle()
	if n := len(posts(h)) - 1; working != 4 || n != 4 {
		t.Fatalf("%d runs had begun, %d posted", working, n)
	}
}

func TestOnePostForOneTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-12")
	h := house.New(t)
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	answers(h, "Only once.")
	lost := false
	h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && !lost {
			lost = true
			return &fakeslack.Fault{AfterEffect: true}
		}
		return nil
	})
	toNextHour(h)
	done := make(chan error, 4)
	for range cap(done) {
		go func() {
			_, err := h.Timer.Pass(context.Background())
			done <- err
		}()
	}
	for range cap(done) {
		h.Must(<-done)
	}
	h.InChannel("Only once.")
	h.Idle()
	if begun(h) != 1 || len(posts(h)) != 1 {
		t.Fatalf("%d runs, %d posts", begun(h), len(posts(h)))
	}
}

func TestAScheduleThatFails(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-13", "SCH-18")
	h := house.New(t)
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	h.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	toNextHour(h)
	h.Due()
	post := h.InChannel("Something went wrong and I couldn’t finish this.", "⏰ Schedule *Alerts* · added by")
	if len(post.Buttons()) != 0 || strings.Contains(post.Plain(), "Try again") {
		t.Errorf("it can be tried again: %s", post.Plain())
	}
	h.Idle()
	long := fakemodel.LongText(30_000)
	answers(h, long)
	toNextHour(h)
	h.Due()
	post = h.InChannel("This answer is longer than one Slack message. Its end is cut off.", "⏰ Schedule *Alerts*")
	if text := post.Plain(); !strings.Contains(text, long[:11_000]) || strings.Contains(text, "STUB_LONG_END") {
		t.Errorf("%d characters are shown", len(text))
	}
	h.Idle()
	if n := len(posts(h)); n != 2 || len(h.Slack.Calls("files.getUploadURLExternal")) != 0 {
		t.Errorf("%d posts", n)
	}
	if n := h.Count("select count(*) from runs where kind = $1 and retry", run.Schedule); n != 0 {
		t.Errorf("%d runs can be tried again", n)
	}
}

func TestTheLogSaysHowEachRunEnded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SCH-20", "HOK-13")
	h := house.New(t)
	schedule, webhook := scheduled(h, "Alerts", "List the open alerts.", "0 * * * *"), hooked(h, "Builds", "x")
	failing := func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} }
	says := func(text string) func(fakemodel.Request) *fakemodel.Reply {
		return func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Text(text) }
	}
	for _, one := range []struct {
		outcome string
		script  func(fakemodel.Request) *fakemodel.Reply
		gone    bool
	}{{"answer", says("Two are open."), false}, {"silent", says(" \n"), false}, {"failed", failing, false}, {"canceled", says("Two are open."), true}} {
		h.Model.SetScript(one.script)
		if one.gone {
			h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
		}
		toNextHour(h)
		taken(h, "a delivery").of(deliver(h, "POST", webhook.Path(), "x"))
		h.Due()
		h.Idle()
		for _, id := range []string{schedule.ID, webhook.ID} {
			rig.Eventually(t, "the line of a run that ended with "+one.outcome, func() bool {
				found := 0
				for line := range strings.Lines(h.Logged()) {
					if strings.Contains(line, `msg="request finished"`) && strings.Contains(line, " trigger="+id+" ") && strings.Contains(line, " outcome="+one.outcome+" ") {
						found++
					}
				}
				return found == 1
			})
		}
	}
	if n := strings.Count(h.Logged(), `msg="request finished"`); n != 8 {
		t.Errorf("%d lines for 8 runs", n)
	}
}

func TestTheLogSaysWhyNothingWasPosted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-38")
	h := house.New(t)
	scheduled(h, "News", "Post what is new.", "0 * * * *")
	long := strings.Repeat("é", 485) + " "
	silent := func(input map[string]any) func(fakemodel.Request) *fakemodel.Reply {
		return func(r fakemodel.Request) *fakemodel.Reply {
			if last := r.Blocks(len(r.Messages) - 1); last[len(last)-1].Type == "tool_result" {
				return fakemodel.Text("marker-after")
			}
			return fakemodel.Tool("stay_silent", input)
		}
	}
	for i, one := range []struct {
		script func(fakemodel.Request) *fakemodel.Reply
		reason string
	}{
		{silent(map[string]any{"reason": " All eleven changes are internal. "}), "All eleven changes are internal."},
		{silent(map[string]any{"reason": long + "glpat-" + strings.Repeat("x", 20) + " and more"}), long + "[redacted] and"},
		{silent(map[string]any{}), "(stay_silent without a reason)"},
		{silent(map[string]any{"reason": 7}), "(stay_silent without a reason)"},
		{silent(map[string]any{"reason": " "}), "(stay_silent without a reason)"},
		{func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Text(" \n") }, "(empty answer)"},
	} {
		h.Model.SetScript(one.script)
		toNextHour(h)
		h.Due()
		h.Idle()
		var id string
		h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs where kind = 'schedule' order by created_at desc limit 1").Scan(&id))
		want := `msg="nothing posted" run=` + id + " reason=" + strconv.Quote(one.reason) + "\n"
		if n := strings.Count(h.Logged(), `msg="nothing posted"`); n != i+1 || !strings.Contains(h.Logged(), want) {
			t.Errorf("%d lines, want %d with %s", n, i+1, want)
		}
	}
	if n := len(posts(h)); n != 0 {
		t.Errorf("%d posts", n)
	}
}
