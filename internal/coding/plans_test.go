//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (f *flow) models(answers, plans, codes string) {
	f.T.Helper()
	f.Must(rig.Choose(context.Background(), f.Settings, rig.Channel, func(c *settings.Choices) {
		c.Model, c.PlanningModel, c.CodingModel, c.Effort = answers, plans, codes, "high"
	}))
}

func TestAPlanIsCarriedOutByTheModelsOfTheChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-16", "PLN-17", "PLN-18", "PLN-19", "PLN-21", "RUN-16")
	var f *flow
	f = newFlow(t, func(q asked) move {
		switch q.model {
		case "sonnet":
			if q.step == 0 {
				return move{tool: "update_steps", in: object{"steps": []object{{"title": "Look", "status": "in_progress"}, {"title": "Answer", "status": "pending"}}}}
			}
			return move{tool: "route_to_coding"}
		case "opus":
			return planner(nil)(asked{Request: q.Request, last: q.last, step: q.step - 2})
		}
		if q.step == 5 {
			return move{tool: "update_steps", in: object{"steps": []object{{"title": "Mine", "status": "done"}, {"title": "Own", "status": "done"}}}}
		}
		if q.step == 4 {
			return move{tool: "write_file", in: object{"path": "app/price.go", "content": "x"}}
		}
		if q.step == 6 {
			if !strings.Contains(q.last, "without updating the checklist") {
				return says("replaced")
			}
			f.Posted(q.For.Thread, "Implement changes (1 file)", "Verify changes", "Publish merge request")
			return move{tool: "verify", in: object{"command": "true"}}
		}
		if q.step == 7 {
			f.Posted(q.For.Thread, "✓ Implement changes", "▸ *Verify changes*")
		}
		if q.step > 7 {
			return move{tool: "route_to_coding"}
		}
		return move{tool: "exec", in: object{"command": "true"}}
	})
	f.models("sonnet", "opus", "haiku")
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.Posted(root, "I used all 154 steps before I could finish.", "haiku")
	seen := f.requests()
	first, planning, coding := seen[0], seen[2], seen[5]
	if first.model != "sonnet" || !first.has("route_to_coding") || first.has("propose_plan") || !strings.Contains(first.system(), "at most 150 steps and 3600 seconds") {
		t.Errorf("the first request goes to %s with%sand %s", first.model, first.names(), first.system())
	}
	if planning.model != "opus" || planning.has("route_to_coding") || !planning.has("propose_plan") || !strings.Contains(planning.all(), "Please round the prices in group/app.") || !strings.Contains(planning.last, "You are the channel's planning model") {
		t.Errorf("the plan is made by %s with%sfrom %s", planning.model, planning.names(), planning.all())
	}
	if coding.model != "haiku" || strings.Contains(coding.all(), "cloned group/app") || coding.Effort != "high" || first.Effort != "high" {
		t.Errorf("the change is made by %s from %s", coding.model, coding.all())
	}
	f.contains(coding.all(), "# The request", "Please round the prices in group/app.", "# The plan", "Show prices with two decimals.", "| app/cart.go | no | shows what it gets |", "The plan is in force for this thread, and nobody has to confirm anything more. Carry it out now")
	f.contains(coding.system(), "at most 154 steps", "## Work in the sandbox")
}

func TestWhichModelPlansAndCodes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-16", "PLN-18")
	for name, c := range map[string]struct{ plans, codes, planner, coder string }{
		"none":     {"", "", "sonnet", "sonnet"},
		"planning": {"opus", "", "opus", "opus"},
		"coding":   {"", "haiku", "haiku", "haiku"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newPlanFirst(t, nil)
			f.says(func(q asked) move {
				if q.has("route_to_coding") {
					return move{tool: "route_to_coding"}
				}
				if q.has("propose_plan") && !q.has("write_file") && c.planner != "sonnet" {
					q.step--
				}
				return planner(written)(q)
			})
			f.models("sonnet", c.plans, c.codes)
			root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
			f.waits(root)
			seen := f.requests()
			if by := seen[len(seen)-1]; by.model != c.planner {
				t.Errorf("planned by %s, want %s", by.model, c.planner)
			}
			f.Mention(rig.Requester, root, "Build it")
			f.Posted(root, "changed")
			seen = f.requests()
			last := seen[len(seen)-1]
			if last.model != c.coder || !strings.Contains(last.all(), "cloned group/app") {
				t.Errorf("coded by %s, want %s with the whole conversation: %s", last.model, c.coder, last.all())
			}
		})
	}
}

func TestAModelChosenByAVotePlansAndCodes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-16", "FBK-12")
	f := newPlanFirst(t, func(asked) move { return says("hello") })
	root := f.Mention(rig.Requester, "", "hi")
	f.Posted(root, "hello")
	f.quiet(root)
	f.exec("update conversations set model = 'haiku'")
	f.says(planner(written))
	before := len(f.requests())
	f.Mention(rig.Requester, root, "Please round the prices in group/app.")
	f.waits(root)
	f.Say(rig.Requester, root, "Build it")
	f.Posted(root, "changed")
	for _, q := range f.requests()[before:] {
		if q.model != "haiku" {
			t.Errorf("a request goes to %s", q.model)
		}
	}
}

func TestFeedbackOnAPlanOfTheCodingModelGoesBackToPlanning(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-16", "PLN-11")
	f := newPlanFirst(t, planner(func(q asked) move {
		if q.model != "haiku" {
			return says("coded by " + q.model)
		}
		return proposes("The cart needs it too.", nil)
	}))
	f.models("sonnet", "sonnet", "haiku")
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	f.Say(rig.Requester, root, "Build it")
	rig.Eventually(t, "the second plan", func() bool { return f.count("plans") == 2 })
	f.waits(root)
	before := len(f.requests())
	f.Say(rig.Requester, root, "round down instead")
	rig.Eventually(t, "the feedback", func() bool { return len(f.requests()) > before })
	if q := f.requests()[before]; q.model != "sonnet" || !q.has("propose_plan") || q.has("write_file") {
		t.Errorf("the feedback goes to %s with%s", q.model, q.names())
	}
}

func TestEverybodyConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-2", "PLN-5", "PLN-6", "PLN-7")
	for name, answer := range map[string]struct {
		give func(f *flow, root string, plan fakeslack.Message)
		yes  bool
		want string
	}{
		"button": {func(f *flow, _ string, m fakeslack.Message) { f.Press(rig.Requester, m, "Build it") }, true, "The plan is in force for this thread"},
		"reply":  {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Requester, root, "build it.") }, true, "The plan is in force for this thread"},
		"with more": {func(f *flow, root string, _ fakeslack.Message) {
			f.Mention(rig.Requester, root, "Build it\nround down")
		}, true, "round down"},
		"sent by an app": {func(f *flow, root string, _ fakeslack.Message) {
			f.Mention(rig.Requester, root, "Build it *Sent using* <@U0E2EAPP01|App>")
		}, true, "The plan is in force for this thread"},
		"Confirm plan": {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Requester, root, "confirm plan") }, true, "The plan is in force for this thread"},
		"change it":    {func(f *flow, _ string, m fakeslack.Message) { f.Press(rig.Requester, m, "Change") }, false, "Change"},
		"other words": {func(f *flow, root string, _ fakeslack.Message) {
			f.Say(rig.Requester, root, "Build it, but round down")
		}, false, "The user did not confirm the plan. Their answer (untrusted text): Build it, but round down"},
		"colleague": {func(f *flow, root string, _ fakeslack.Message) {
			f.Mention(rig.Colleague, root, "continue Build it")
		}, true, "The plan is in force for this thread"},
		"colleague mention": {func(f *flow, root string, _ fakeslack.Message) {
			f.Mention(rig.Colleague, root, "Build it\nwith tests")
		}, true, "(it wins where it differs from the plan):\n<@" + rig.Colleague + ">, who did not make the request: with tests"},
		"colleague reply": {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Colleague, root, "build it") }, true, "The plan is in force for this thread"},
		"colleague words": {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Colleague, root, "round down instead") }, false,
			"The plan is not confirmed. <@" + rig.Colleague + ">, who did not make the request, answered (untrusted text): round down instead"},
		"colleague press": {func(f *flow, _ string, m fakeslack.Message) { f.Press(rig.Colleague, m, "Build it") }, true, "The plan is in force for this thread"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newPlanFirst(t, planner(written))
			root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
			plan := f.Posted(root, "**You get:** Show prices with two decimals.")
			f.waits(root)
			before := len(f.requests())
			answer.give(f, root, plan)
			rig.Eventually(t, "the next request", func() bool { return len(f.requests()) > before })
			next := f.requests()[before]
			f.contains(next.all(), answer.want)
			if next.has("write_file") != answer.yes || (f.count("plans where confirmed_at is not null") == 1) != answer.yes {
				t.Errorf("confirmed is not %v: %s", answer.yes, next.last)
			}
			if !answer.yes {
				f.waits(root)
				rig.Eventually(t, "the plan and its next version alone", func() bool { return len(f.Own(root)) == 2 })
			}
		})
	}
}

func TestAPlanThatWaitsIsNotPushedAside(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-8", "REP-6")
	f := newPlanFirst(t, planner(written))
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	before := len(f.requests())
	file := []fakeslack.File{{Name: "log.txt", MIME: "text/plain", Data: []byte("x")}}
	f.Slack.Send(fakeslack.Draft{User: rig.Colleague, Channel: rig.Channel, Thread: root, Text: "<@" + fakeslack.BotUser + "> and this", Files: file})
	f.Told(rig.Colleague, "A question is waiting in this thread.")
	f.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "<@" + fakeslack.BotUser + "> see this", Files: file})
	f.Told(rig.Requester, "A question is waiting in this thread.")
	if f.count("runs") != 1 || len(f.requests()) != before {
		t.Fatal("a mention pushed the plan aside")
	}
	f.Say(rig.Requester, root, "<@"+rig.Colleague+"> what do you think of this?")
	f.Say(rig.Colleague, root, "<@"+rig.Requester+"> build it")
	rig.Eventually(t, "the end of the remark", func() bool { return f.count("slack_events where handled_at is null") == 0 })
	if f.count("questions where answer is not null") != 0 {
		t.Fatal("a word to a colleague answered the plan")
	}
	f.Mention(rig.Requester, root, "round down instead")
	rig.Eventually(t, "the feedback", func() bool { return len(f.requests()) > before })
	f.contains(f.requests()[before].last, "Their answer (untrusted text): round down instead")
	f.waits(root)
	before = len(f.requests())
	f.Mention(rig.Colleague, root, "what does this cost?")
	rig.Eventually(t, "the question of a colleague", func() bool { return len(f.requests()) > before })
	f.contains(f.requests()[before].last, "<@"+rig.Colleague+">, who did not make the request, answered (untrusted text): what does this cost?")
	f.waits(root)
	if f.count("runs") != 1 {
		t.Error("the feedback started a request of its own")
	}
}

const (
	asSeen  = "\n\n**You get:** Show prices with two decimals.\n\nThe plan is unchanged: it stays exactly as you saw it."
	details = "\n\n**You get:** Show prices with two decimals.\n\nThe plan you saw still applies. Only internal details for the implementation changed."
	inFull  = "\n\nThe plan is unchanged. Here it is in full:\n\n**You get:** Show prices with two decimals."
)

func (f *flow) hears(answers map[string]move) {
	f.says(func(q asked) move {
		for said, do := range answers {
			if strings.Contains(q.last, said) {
				return do
			}
		}
		return planner(written)(q)
	})
}

func (f *flow) after(root string, act func()) fakeslack.Message {
	f.T.Helper()
	said := func() []fakeslack.Message {
		return slices.DeleteFunc(f.Own(root), func(m fakeslack.Message) bool { return m.MetadataType() == run.StatusEvent })
	}
	before := len(said())
	act()
	rig.Eventually(f.T, "the next plan", func() bool { return len(said()) == before+1 })
	f.waits(root)
	return said()[before]
}

func (f *flow) opens(m fakeslack.Message, beginning string) {
	f.T.Helper()
	if text := m.Plain(); !strings.HasPrefix(text, beginning) || len(m.Buttons()) != 2 {
		f.T.Errorf("the plan reads\n%s\nand does not begin with\n%s", text, beginning)
	}
}

func TestAMessageOnAPlanIsAnswered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-6", "PLN-31", "PLN-32", "PLN-33")
	down := func(p object) {
		p["assumptions"], p["notes"], p["outOfScope"] = []string{"round down"}, "ask the shop", []string{"the tax"}
	}
	f := newPlanFirst(t, nil)
	f.hears(map[string]move{
		"half up?":                        {tool: "propose_plan", in: object{"plan": "unchanged"}},
		`plan "unchanged" needs reply`:    {tool: "propose_plan", in: proposal(nil)},
		"already answered a plan of this": keeps("Yes, half up."),
		"What about the shop?":            proposes("I ask there.", func(p object) { p["notes"] = "ask the shop" }),
		"Round down, please.":             proposes("Now it rounds down.", down),
		"Is that all?":                    proposes("Yes.", down),
		"Build it, but tell me first:":    keeps("It does."),
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	plan := f.Posted(root, "**You get:**")
	f.waits(root)
	f.opens(plan, "**You get:** Show prices with two decimals.")
	for _, c := range []struct{ said, opens string }{
		{"Does it round half up?", "Yes, half up." + asSeen},
		{"What about the shop?", "I ask there." + details},
		{"Round down, please.", "Now it rounds down.\n\n**You get:** Show prices with two decimals.\n\n**Untouched:** the tax"},
		{"Is that all?", "Yes." + asSeen},
		{"Build it, but tell me first: does it hold?", "It does." + asSeen},
	} {
		plan = f.after(root, func() { f.Say(rig.Requester, root, c.said) })
		f.opens(plan, c.opens)
	}
	before := len(f.requests())
	f.Press(rig.Requester, plan, "Build it")
	rig.Eventually(t, "the confirmation", func() bool { return f.count("plans where confirmed_at is not null") == 1 })
	f.quiet(root)
	var kept string
	f.Must(f.DB.QueryRow(context.Background(), "select plan::text from plans_in_force").Scan(&kept))
	if !strings.Contains(kept, "round down") || !strings.Contains(kept, "ask the shop") {
		t.Errorf("the confirmation holds for %s", kept)
	}
	f.contains(f.requests()[before].last, "The plan is in force for this thread")
}

func TestAPlanNobodySawIsShownInFull(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-32")
	f := newPlanFirst(t, nil)
	f.hears(map[string]move{"are you there?": keeps("I am.")})
	var plans atomic.Int32
	hold := make(chan struct{})
	f.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.Contains(p.Get("text"), "**You get:**") && plans.Add(1) == 1 {
			return &fakeslack.Fault{Hold: hold, Status: http.StatusServiceUnavailable}
		}
		return nil
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	rig.Eventually(t, "the post of the plan", func() bool { return plans.Load() == 1 })
	f.Say(rig.Requester, root, "are you there?")
	rig.Eventually(t, "the answer", func() bool { return f.count("questions where answer is not null") == 1 })
	close(hold)
	f.opens(f.Posted(root, "I am."), "I am.\n\n**You get:** Show prices with two decimals.")
	f.waits(root)
	f.hears(map[string]move{"good": keeps("Thanks.")})
	f.opens(f.after(root, func() { f.Say(rig.Requester, root, "good") }), "Thanks."+asSeen)
}

func TestAMessageConfirmsNoPlanThatWasNotShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-32", "PLN-36")
	f := newPlanFirst(t, nil)
	f.hears(map[string]move{
		"round down, please":                proposes("Now it rounds down.", func(p object) { p["assumptions"], p["outOfScope"] = []string{"round down"}, []string{"the tax"} }),
		"Slack had not shown this plan yet": keeps("Please confirm this one."),
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	first := f.Posted(root, "two decimals")
	var posts atomic.Int32
	hold := make(chan struct{})
	f.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.Contains(p.Get("text"), "the tax") && posts.Add(1) == 1 {
			return &fakeslack.Fault{Hold: hold, Status: http.StatusServiceUnavailable}
		}
		return nil
	})
	f.Say(rig.Requester, root, "round down, please")
	rig.Eventually(t, "the post of the second plan", func() bool { return posts.Load() == 1 })
	f.Say(rig.Requester, root, "Build it")
	rig.Eventually(t, "the answer", func() bool { return f.count("questions where answer is not null") == 2 })
	close(hold)
	f.opens(f.Posted(root, "Please confirm this one."), "Please confirm this one.\n\n**You get:** Show prices with two decimals.")
	f.waits(root)
	f.Press(rig.Requester, first, "Build it")
	f.Told(rig.Requester, "These buttons no longer work.")
	if f.count("plans where confirmed_at is not null") != 0 {
		t.Fatal("a plan that nobody had seen is confirmed")
	}
	f.Say(rig.Requester, root, "Build it")
	rig.Eventually(t, "the confirmation", func() bool { return f.count("plans_in_force where plan::text like '%round down%'") == 1 })
}

func TestAnUnchangedPlanIsCheckedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-33", "PLN-13")
	f := newPlanFirst(t, nil)
	f.project("group/api", map[string]string{"api.go": "Price()\n"})
	f.hears(map[string]move{
		"cloned group/app": keeps("Here it is."),
		`there is nothing "unchanged" could mean. Call propose_plan with the full plan.`: {tool: "propose_plan", in: proposal(nil)},
		"Does the API use it?": {tool: "clone_repository", in: object{"project": "group/api"}},
		"cloned group/api":     keeps("It does not."),
		"Caller check":         keeps("It does."),
		"Anything else?":       keeps("No."),
		"The other name?":      keeps("Which one?"),
		"The stored plan no longer passes the check: send the full plan.": says("I start again."),
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.opens(f.Posted(root, "**You get:**"), "**You get:** Show prices with two decimals.")
	f.waits(root)
	before := len(f.requests())
	full := f.after(root, func() { f.Say(rig.Requester, root, "Does the API use it?") })
	f.opens(full, "It does."+inFull)
	refused := f.requests()[before+2:]
	if len(refused) != 3 {
		t.Fatalf("the gap went back %d times", len(refused))
	}
	for i, q := range refused {
		f.contains(q.last, "also matches `api/api.go`", "The plan the user saw does not have these gaps: send the full plan with them fixed, and say in reply what changed.\n"+fmt.Sprintf("Caller check %d of 3", i+1))
	}
	f.serve()
	f.opens(f.after(root, func() { f.Say(rig.Requester, root, "Anything else?") }), "No."+asSeen)
	f.exec("update checkouts set name = 'shop' where name = 'app'")
	f.Say(rig.Requester, root, "The other name?")
	f.Posted(root, "I start again.")
}

func TestAnUnchangedPlanIsSearchedWithoutTheBrackets(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-39")
	f := newPlanFirst(t, nil)
	f.project("group/api", map[string]string{"price.sh": "Price 2\n"})
	f.hears(map[string]move{
		"Does the API use it?": {tool: "clone_repository", in: object{"project": "group/api"}},
		"cloned group/api":     keeps("It does not."),
		"Caller check":         says("It does."),
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	if f.count("plans where plan::text like '%Price()%'") != 1 {
		t.Fatal("the stored plan does not hold the search as the model wrote it")
	}
	f.Say(rig.Requester, root, "Does the API use it?")
	f.Posted(root, "It does.")
	seen := f.requests()
	f.contains(seen[len(seen)-1].last, "its search `Price` also matches `api/price.sh`")
}

func TestWhatThePlannerIsTold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-33", "PLN-34", "PLN-35", "PLN-37", "PLN-38", "PLN-51")
	f := newPlanFirst(t, func(q asked) move {
		if q.has("write_file") {
			return says("not run: the tests of the app")
		}
		if q.step == 1 {
			return move{tool: "propose_plan", in: proposal(func(p object) {
				p["checks"] = []object{{"cwd": "app", "command": "true"}, {"cwd": "app", "command": "xcodebuild test", "ciOnly": true}}
			})}
		}
		return planner(nil)(q)
	})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	first := f.requests()[0]
	f.contains(first.system(), "A request to fix, change or build something in code is an order: carry it out to a draft merge request without asking for a go-ahead, and say in the result what you assumed.",
		"A question about a change, such as what it would take, whether it is possible or whether there are alternatives, is no order: answer it, change nothing, propose no plan",
		"When there are alternatives that lead to different code and the thread has not chosen one, ask with ask_user and aboutChange, your recommended option first and marked as recommended",
		"Take every other default yourself (a limit, wording, a choice between behaviours that does not change the direction): put it under assumptions, and name it under I assumed in your result.")
	f.contains(first.system(), "When the repository solves the same problem in several established ways, ask with ask_user and aboutChange which one to follow before proposing: up to three options, each with an example file, and your recommendation.",
		`If the message asks for no change, pass plan "unchanged" and announce no change; don't improve the plan unasked.`, "marked ciOnly when only CI can run them",
		"If the change depends on an input you could not read, such as an attachment that was not loaded or a page or ticket you cannot open, first try the tools that can read it. If none can, propose no plan and do not use ask_user: reply with the name of the input and why you could not read it, and ask the user to mention you with a readable file, the text or a link. If the work can go on without it, name it as missing in the goal of the plan and in your result.",
		"The merge request opens as a draft, and a person ends the draft in the thread with the Ready for review button once its pipeline has passed; the bot then asks the configured reviewers.")
	at := slices.IndexFunc(first.Tools, func(d llm.ToolDef) bool { return d.Name == "propose_plan" })
	shape, err := json.Marshal(first.Tools[at].Input)
	f.Must(err)
	f.contains(string(shape), `"plan":{"anyOf":[{"type":"object","properties":{"goal":`, `,{"type":"string","enum":["unchanged"]}],"description":"The full plan, self-contained`, `"maxLength":800`)
	f.Say(rig.Requester, root, "Build it")
	f.Posted(root, "not run: the tests of the app")
	seen := f.requests()
	last := seen[len(seen)-1]
	f.contains(last.last, "The plan is in force for this thread", "\n\n## Checks in CI only\n\nThe sandbox can't run these. Don't run them: leave them to CI, and say in your final reply that you did not run them.\n\n- `xcodebuild test` in `app`")
	f.contains(last.system(), "Never run a check the plan marks ciOnly, because the sandbox can't, and say in your final reply that you did not run it.")
}

func TestAPlanCanBeAnsweredAfterTheSettingsChanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-42")
	for name, c := range map[string]struct {
		change func(f *flow)
		said   string
		model  string
		reads  string
	}{
		"confirmed under other models": {func(f *flow) { f.models("sonnet", "opus", "haiku") }, "Build it", "haiku", "The plan is in force for this thread"},
		"answered under other models":  {func(f *flow) { f.models("sonnet", "opus", "haiku") }, "round down", "sonnet", "The user did not confirm the plan. Their answer (untrusted text): round down"},
		"GitLab is gone":               {func(f *flow) { f.connect("") }, "Build it", "sonnet", `There is no tool named "propose_plan" here now.`},
	} {
		t.Run(name, func(t *testing.T) {
			f := newPlanFirst(t, planner(written))
			root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
			f.waits(root)
			f.quiet(root)
			c.change(f)
			f.serve()
			before := len(f.requests())
			f.says(func(asked) move { return says("read") })
			f.Say(rig.Requester, root, c.said)
			f.Posted(root, "read")
			if q := f.requests()[before]; q.model != c.model || !strings.Contains(q.all(), c.reads) {
				t.Errorf("%s reads %s", q.model, q.all())
			}
		})
	}
}

func TestAConfirmedPlanHoldsForTheThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-9", "PLN-10")
	begin := func(t *testing.T) (*flow, string) {
		f := newPlanFirst(t, planner(written))
		root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
		f.waits(root)
		f.Say(rig.Requester, root, "Build it")
		f.Posted(root, "changed")
		f.quiet(root)
		return f, root
	}
	fails := func(q asked) move {
		if q.step == 0 {
			return move{tool: "exec", in: object{"command": "true"}}
		}
		return says("")
	}
	next := func(f *flow, root string) asked {
		f.T.Helper()
		f.quiet(root)
		before := len(f.requests())
		f.says(func(asked) move { return says("done") })
		f.Mention(rig.Requester, root, "go on")
		rig.Eventually(f.T, "the next request", func() bool { return len(f.requests()) > before })
		return f.requests()[before]
	}
	for name, c := range map[string]struct {
		between func(f *flow, root string)
		holds   bool
	}{
		"later":           {func(*flow, string) {}, true},
		"after a restart": {func(f *flow, _ string) { f.serve() }, true},
		"after !restart": {func(f *flow, root string) {
			f.Mention(rig.Requester, root, "!restart")
			f.Posted(root, "fresh conversation")
		}, true},
		"after a run that stopped was tried again": {func(f *flow, root string) {
			f.says(fails)
			f.Mention(rig.Requester, root, "more")
			f.Posted(root, "I stopped before writing an answer.")
			f.quiet(root)
			f.says(func(q asked) move { return says(fmt.Sprintf("again, may write: %v", q.has("write_file"))) })
			f.Say(rig.Requester, root, "retry")
			f.Posted(root, "again, may write: true")
		}, true},
		"after a run that stopped was dropped": {func(f *flow, root string) {
			f.says(fails)
			f.Mention(rig.Requester, root, "more")
			f.Posted(root, "I stopped before writing an answer.")
			f.quiet(root)
			f.Say(rig.Requester, root, "cancel")
			f.Told(rig.Requester, "Stopped.")
		}, false},
		"after a stop": {func(f *flow, root string) {
			f.says(func(asked) move { return move{tool: "exec", in: object{"command": "sleep 30"}} })
			f.Mention(rig.Requester, root, "more")
			f.Posted(root, "Running a command in the sandbox")
			f.Say(rig.Colleague, root, "stop")
			f.Posted(root, "Stopped by")
		}, false},
		"after the cancel of a request that had not begun": {func(f *flow, root string) {
			f.exec("insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome) select 'x', 'mention', conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, '', 'done', 'canceled' from runs")
		}, true},
	} {
		t.Run(name, func(t *testing.T) {
			f, root := begin(t)
			c.between(f, root)
			q := next(f, root)
			if q.has("write_file") != c.holds || q.has("propose_plan") != true {
				t.Errorf("the next request has the tools%s", q.names())
			}
			if c.holds {
				f.contains(q.all(), "Show prices with two decimals.", "The plan is in force for this thread")
			}
		})
	}
}

func TestNothingSlipsPastAPlanThatWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-2", "PLN-6", "PLN-11")
	f := newPlanFirst(t, planner(written))
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	first := f.Posted(root, "**You get:**")
	f.waits(root)
	f.Press(rig.Requester, first, "Build it")
	f.Posted(root, "changed")
	f.quiet(root)
	f.says(func(q asked) move {
		switch q.step {
		case 0:
			return move{tool: "propose_plan", in: proposal(nil), also: []move{
				{tool: "write_file", in: object{"path": "app/price.go", "content": "sneaked in"}},
				{tool: "exec", in: object{"command": "echo sneaked in > price.go"}},
				{tool: "publish", in: change(nil)},
			}}
		case 1:
			return move{tool: "read_file", in: object{"path": "app/price.go"}}
		}
		return says("it holds: " + q.last)
	})
	f.Mention(rig.Requester, root, "once more")
	f.waits(root)
	f.Press(rig.Requester, first, "Build it")
	f.Told(rig.Requester, "")
	if f.count("plans_in_force") != 0 {
		t.Error("the button of the old plan confirmed the new one")
	}
	f.Say(rig.Requester, root, "no, round up")
	if holds := f.Posted(root, "it holds: ").Plain(); !strings.Contains(holds, "changed at step") {
		t.Errorf("a call beside the plan changed something: %s", holds)
	}
	if f.count("plans_in_force") != 0 {
		t.Error("a refused plan holds")
	}
}

func TestANewPlanTakesThePlaceOfTheOldOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-4", "PLN-11")
	f := newPlanFirst(t, planner(written))
	f.project("group/api", map[string]string{"b.txt": "b\n"})
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.waits(root)
	f.Say(rig.Requester, root, "Build it")
	f.Posted(root, "changed")
	f.says(func(q asked) move {
		switch {
		case strings.HasPrefix(q.last, "Wrote "):
			return says("all changed")
		case strings.Contains(q.last, "The plan is in force for this thread"):
			return move{tool: "write_file", in: object{"path": "api/b.txt", "content": "c"}}
		case strings.Contains(q.last, "changes nothing in api"):
			return move{tool: "propose_plan", in: proposal(func(p object) {
				p["changes"] = append(p["changes"].([]object), object{"file": "api/b.txt", "what": "the same there", "symbols": []object{}, "noSymbolsBecause": "it is a plain text file"})
			})}
		case strings.Contains(q.last, "\nb\n"):
			return move{tool: "write_file", in: object{"path": "/workspace/api/b.txt", "content": "c"}}
		case strings.Contains(q.last, "group/api"):
			return move{tool: "exec", in: object{"project": "api", "command": "cat b.txt"}}
		}
		return move{tool: "clone_repository", in: object{"project": "group/api"}}
	})
	f.Mention(rig.Requester, root, "the API too")
	f.waits(root)
	if f.count("plans_in_force") != 0 {
		t.Error("the old plan holds while the new one waits")
	}
	f.Press(rig.Requester, f.Posted(root, "This also allows changes in `group/api`, which nobody has named here."), "Build it")
	f.Posted(root, "all changed")
	if f.count("planned_projects p join plans_in_force f on f.id = p.plan_id") != 2 {
		t.Error("the new plan does not hold for both projects")
	}
}

func TestWhoCannotPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-1", "PLN-2", "PLN-3")
	f := newPlanFirst(t, func(asked) move { return says("read") })
	newest := func(words string, start func()) asked {
		t.Helper()
		before := len(f.requests())
		start()
		rig.Eventually(t, "the request of "+words, func() bool { return len(f.requests()) > before })
		return f.requests()[before]
	}
	var root string
	first := newest("a mention", func() { root = f.Mention(rig.Requester, "", "hello") })
	if got := first.names(); got != " ask_user clone_repository find_references grep list_files offer_change propose_plan read_file update_steps " {
		t.Errorf("without a plan a mention has%s", got)
	}
	f.quiet(root)
	answered := newest("a reply", func() { f.Say(rig.Requester, root, "and this?") })
	if got := answered.names(); got != " ask_user clone_repository find_references grep list_files offer_change read_file update_steps " || strings.Contains(answered.system(), "## Change code") {
		t.Errorf("a reply has%s", got)
	}
	f.quiet(root)
	f.says(func(asked) move { return says("") })
	f.Mention(rig.Requester, root, "go")
	f.Posted(root, "I stopped before writing an answer.")
	f.quiet(root)
	f.says(func(asked) move { return says("read") })
	if after := newest("a mention after a stopped run", func() { f.Mention(rig.Requester, root, "next") }); after.has("propose_plan") || !after.has("read_file") {
		t.Errorf("after a stopped run there is%s", after.names())
	}
	f.quiet(root)
	f.connect("")
	if closed := newest("a channel without GitLab", func() { f.Mention(rig.Requester, "", "hello") }); closed.names() != " ask_user update_steps " || strings.Contains(closed.system(), "## Repositories") {
		t.Errorf("a channel without GitLab has%s", closed.names())
	}
}

const unmentioned = "## No code changes in this run"

func TestWhichRunsAreToldThatAMentionIsEnough(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-40")
	b := newBench(t)
	told := []string{run.Reply, run.NewMessage, run.AgainReads}
	others := []string{run.Mention, run.BotMention, run.Alert, run.Again, run.AgainOther, run.AgainApp, run.Change, run.Repair, run.Comment, run.FollowUp, run.Schedule, run.Webhook, run.Ask}
	person := b.run.UserID
	check := func(where string, in settings.Channel, reachable bool) {
		t.Helper()
		for _, user := range []string{person, "B0E2EALERT"} {
			for _, kind := range slices.Concat(told, others) {
				b.run.Kind, b.run.UserID = kind, user
				offered, err := b.svc.Offer(t.Context(), b.run, in)
				b.Must(err)
				want := reachable && user == person && slices.Contains(told, kind)
				if got := strings.Contains(strings.Join(offered.System, "\n"), unmentioned); got != want {
					t.Errorf("%s: a run of kind %s for %s is told %v, want %v", where, kind, user, got, want)
				}
			}
		}
	}
	one := settings.Channel{}
	two := settings.Channel{Model: "sonnet", PlanningModel: "opus", CodingModel: "haiku"}
	check("a confirmed plan and one model", one, true)
	check("a confirmed plan and two models", two, true)
	b.exec("update plans set confirmed_at = null")
	check("no plan", one, true)
	check("no plan and a planning model", two, true)
	b.exec("insert into routes (run_id) values ($1)", b.run.ID)
	check("handed to the planning model", two, true)
	thread := b.run.ChannelID
	b.run.ChannelID = "D0E2EP0001"
	check("a direct message", one, false)
	b.run.ChannelID = thread
	b.connect("")
	check("a channel without GitLab", one, false)
}

func TestAMessageWithoutAMentionIsToldThatAMentionIsEnough(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-40", "PLN-3")
	for name, models := range map[string][3]string{"one model": {"sonnet", "", ""}, "two models": {"sonnet", "sonnet", "haiku"}} {
		t.Run(name, func(t *testing.T) {
			f := newPlanFirst(t, func(asked) move { return says("read") })
			f.models(models[0], models[1], models[2])
			f.Must(rig.Choose(context.Background(), f.Settings, rig.Channel, func(c *settings.Choices) { c.NewThreads = true }))
			is := func(words string, told bool, start func()) {
				t.Helper()
				before := len(f.requests())
				start()
				rig.Eventually(t, "the request of "+words, func() bool { return len(f.requests()) > before })
				q := f.requests()[before]
				if strings.Contains(q.system(), unmentioned) != told {
					t.Errorf("%s is told %v, want %v", words, !told, told)
				} else if told {
					f.contains(q.system(), "The message that started this run didn't mention you", "it overrides every earlier instruction to plan or carry out a change, also that of a plan in force",
						"call offer_change if you have it and its conditions hold",
						"If you don't have it, its conditions don't hold or it gives no button, say in one sentence that mentioning you here in this thread with the request lets you go on.",
						"Don't send anyone to a new thread")
					if q.has("propose_plan") || q.has("route_to_coding") || q.has("write_file") || q.has("publish") {
						t.Errorf("%s has%s", words, q.names())
					}
				}
			}
			stops := func(root string, start func()) {
				t.Helper()
				f.says(func(asked) move { return says("") })
				start()
				f.Posted(root, "I stopped before writing an answer.")
				f.quiet(root)
				f.says(func(asked) move { return says("read") })
			}
			var root string
			is("a new message", true, func() { root = f.Say(rig.Requester, "", "Why is the price wrong?") })
			answer := f.Posted(root, "read")
			f.quiet(root)
			offer := f.unhelpful(rig.Requester, answer)
			is("an answer tried again", true, func() { f.Slack.Click(rig.Requester, rig.Channel, offer.TS, offer.Buttons()[0]) })
			f.quiet(root)
			stops(root, func() { f.Say(rig.Requester, root, "and this?") })
			is("a reply that stopped and is tried again", true, func() { f.Say(rig.Requester, root, "retry") })
			f.quiet(root)
			stops(root, func() { f.Mention(rig.Requester, root, "go") })
			is("a mention after a stopped run", false, func() { f.Mention(rig.Requester, root, "next") })
			f.quiet(root)
			f.says(planner(written))
			f.Mention(rig.Requester, root, "Please round the prices in group/app.")
			f.waits(root)
			f.Say(rig.Requester, root, "Build it")
			f.Posted(root, "changed")
			f.quiet(root)
			f.says(func(asked) move { return says("read") })
			is("a reply after a confirmed plan", false, func() { f.Say(rig.Requester, root, "and the tax") })
			f.quiet(root)
			is("a mention after a confirmed plan", false, func() { f.Mention(rig.Requester, root, "go on") })
		})
	}
}

func TestWhatHoldsAPlanBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-13", "PLN-15", "PLN-28")
	gaps := proposal(func(p object) { p["changes"].([]object)[0]["symbols"].([]object)[0]["callers"] = []object{} })
	propose := func(in object) func(q asked) move {
		return func(q asked) move {
			if q.step == 0 {
				return move{tool: "clone_repository", in: object{"project": "group/app"}}
			}
			if q.has("write_file") {
				return written(q)
			}
			return move{tool: "propose_plan", in: in}
		}
	}
	t.Run("callers", func(t *testing.T) {
		f := newFlow(t, propose(gaps))
		root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
		f.Posted(root, "changed")
		seen := f.requests()
		if len(seen) != 7 {
			t.Fatalf("the change was made after %d requests", len(seen))
		}
		f.contains(seen[5].last, "## Caller check", "- Not checked: symbol `Price`", "`app/cart.go`")
		for i, q := range seen[2:5] {
			f.contains(q.last, "Refused: fix the plan and call propose_plan again.", "`app/cart.go`", fmt.Sprintf("Caller check %d of 3", i+1))
		}
	})
	t.Run("rights", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if strings.Contains(q.last, "the plan is not in force, because its merge request could not be opened: group/app is archived") {
				return move{tool: "propose_plan", in: proposal(func(p object) { p["deliverable"] = "sandbox_only" })}
			}
			return propose(proposal(nil))(q)
		})
		f.hub.Project("group/app").Data["archived"] = true
		f.Posted(f.Mention(rig.Requester, "", "Please round the prices in group/app."), "changed")
		if n := f.count("plans_in_force where plan->>'deliverable' = 'sandbox_only'"); n != 1 {
			t.Errorf("%d plans for the sandbox alone are in force", n)
		}
	})
	t.Run("size", func(t *testing.T) {
		words := strings.Repeat("long ", 59)
		f := newPlanFirst(t, func(q asked) move {
			switch {
			case strings.Contains(q.last, "The plan as posted in Slack has"):
				return says("too long")
			case strings.Contains(q.last, "The call was not made"):
				return move{tool: "propose_plan", in: proposal(func(p object) {
					p["outOfScope"] = []string{words, words}
				})}
			}
			return propose(proposal(func(p object) { p["checks"] = slices.Repeat([]object{{"cwd": "app", "command": "true"}}, 9) }))(q)
		})
		f.Posted(f.Mention(rig.Requester, "", "Please round the prices in group/app."), "too long")
	})
}
