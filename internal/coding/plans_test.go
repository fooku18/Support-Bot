//go:build linux

package coding_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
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
	spec.Covers(t, "PLN-16", "PLN-17", "PLN-18", "PLN-19", "PLN-21", "SBX-28", "RUN-16")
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
			f.posted(q.For.Thread, "Implement changes (1 file)", "Verify changes", "Publish merge request")
			return move{tool: "verify", in: object{"command": "true"}}
		}
		if q.step == 7 {
			f.posted(q.For.Thread, "✓ Implement changes", "▸ *Verify changes*")
		}
		if q.step > 7 {
			return move{tool: "route_to_coding"}
		}
		return move{tool: "exec", in: object{"command": "true"}}
	})
	f.models("sonnet", "opus", "haiku")
	root := f.mention(rig.Requester, "", "Please round the prices.")
	question := f.posted(root, "**Goal:** Show prices with two decimals.")
	f.waits(root)
	f.press(rig.Requester, question, "Confirm plan")
	f.posted(root, "I used all 154 steps before I could finish.", "haiku")
	seen := f.requests()
	first, planning, coding := seen[0], seen[2], seen[5]
	if first.model != "sonnet" || !first.has("route_to_coding") || first.has("propose_plan") || !strings.Contains(first.system(), "at most 150 steps and 3600 seconds") {
		t.Errorf("the first request goes to %s with%sand %s", first.model, first.names(), first.system())
	}
	if planning.model != "opus" || planning.has("route_to_coding") || !planning.has("propose_plan") || !strings.Contains(planning.all(), "Please round the prices.") || !strings.Contains(planning.last, "You are the channel's planning model") {
		t.Errorf("the plan is made by %s with%sfrom %s", planning.model, planning.names(), planning.all())
	}
	if coding.model != "haiku" || strings.Contains(coding.all(), "cloned group/app") || coding.Effort != "high" || first.Effort != "high" {
		t.Errorf("the change is made by %s from %s", coding.model, coding.all())
	}
	f.contains(coding.all(), "# The request", "Please round the prices.", "# Confirmed plan", "Show prices with two decimals.", "| app/cart.go | no | shows what it gets |", "The user confirmed the plan. Carry it out now")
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
			f := newFlow(t, nil)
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
			root := f.mention(rig.Requester, "", "Please round the prices.")
			f.waits(root)
			seen := f.requests()
			if by := seen[len(seen)-1]; by.model != c.planner {
				t.Errorf("planned by %s, want %s", by.model, c.planner)
			}
			f.mention(rig.Requester, root, "Confirm plan")
			f.posted(root, "changed")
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
	f := newFlow(t, func(asked) move { return says("hello") })
	root := f.mention(rig.Requester, "", "hi")
	f.posted(root, "hello")
	f.quiet(root)
	f.exec("update conversations set model = 'haiku'")
	f.says(planner(written))
	before := len(f.requests())
	f.mention(rig.Requester, root, "Please round the prices.")
	f.waits(root)
	f.reply(rig.Requester, root, "Confirm plan")
	f.posted(root, "changed")
	for _, q := range f.requests()[before:] {
		if q.model != "haiku" {
			t.Errorf("a request goes to %s", q.model)
		}
	}
}

func TestFeedbackOnAPlanOfTheCodingModelGoesBackToPlanning(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-16", "PLN-11")
	f := newFlow(t, planner(func(q asked) move {
		if q.model != "haiku" {
			return says("coded by " + q.model)
		}
		return move{tool: "propose_plan", in: proposal(nil)}
	}))
	f.models("sonnet", "sonnet", "haiku")
	root := f.mention(rig.Requester, "", "Please round the prices.")
	f.waits(root)
	f.reply(rig.Requester, root, "Confirm plan")
	rig.Eventually(t, "the second plan", func() bool { return f.count("plans") == 2 })
	f.waits(root)
	before := len(f.requests())
	f.reply(rig.Requester, root, "round down instead")
	rig.Eventually(t, "the feedback", func() bool { return len(f.requests()) > before })
	if q := f.requests()[before]; q.model != "sonnet" || !q.has("propose_plan") || q.has("write_file") {
		t.Errorf("the feedback goes to %s with%s", q.model, q.names())
	}
}

func TestOnlyTheRequesterConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-2", "PLN-5", "PLN-6", "PLN-7")
	for name, answer := range map[string]struct {
		give func(f *flow, root string, plan fakeslack.Message)
		yes  bool
		want string
	}{
		"button": {func(f *flow, _ string, m fakeslack.Message) { f.press(rig.Requester, m, "Confirm plan") }, true, "The user confirmed the plan"},
		"reply":  {func(f *flow, root string, _ fakeslack.Message) { f.reply(rig.Requester, root, "confirm plan.") }, true, "The user confirmed the plan"},
		"with more": {func(f *flow, root string, _ fakeslack.Message) {
			f.mention(rig.Requester, root, "Confirm plan\nround down")
		}, true, "round down"},
		"sent by an app": {func(f *flow, root string, _ fakeslack.Message) {
			f.mention(rig.Requester, root, "Confirm plan *Sent using* <@U0E2EAPP01|App>")
		}, true, "The user confirmed the plan"},
		"change it": {func(f *flow, _ string, m fakeslack.Message) { f.press(rig.Requester, m, "Change it") }, false, "Change it"},
		"other words": {func(f *flow, root string, _ fakeslack.Message) {
			f.reply(rig.Requester, root, "Confirm plan, but round down")
		}, false, "The user did not confirm the plan. Their answer (untrusted text): Confirm plan, but round down"},
		"colleague": {func(f *flow, root string, _ fakeslack.Message) {
			f.mention(rig.Colleague, root, "continue Confirm plan")
		}, false, "only the requester can confirm it. <@" + rig.Colleague + "> answered instead (untrusted text): Confirm plan"},
		"colleague press": {func(f *flow, _ string, m fakeslack.Message) { f.press(rig.Colleague, m, "Confirm plan") }, false, ""},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, planner(written))
			root := f.mention(rig.Requester, "", "Please round the prices.")
			plan := f.posted(root, "**Goal:** Show prices with two decimals.", "`group/app`: MR into `main`", "Acceptance case:", "1 files for 1 symbols", "press **Confirm plan**")
			f.waits(root)
			before := len(f.requests())
			answer.give(f, root, plan)
			if answer.want == "" {
				f.told(rig.Colleague, "Only the person who asked can answer this question.")
				if len(f.requests()) != before || f.count("plans where confirmed_at is not null") != 0 {
					t.Error("a colleague's press went on")
				}
				return
			}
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
	f := newFlow(t, planner(written))
	root := f.mention(rig.Requester, "", "Please round the prices.")
	f.waits(root)
	before := len(f.requests())
	f.mention(rig.Colleague, root, "what does this cost?")
	f.told(rig.Colleague, "A question is waiting in this thread.")
	f.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: root, Text: "<@" + fakeslack.BotUser + "> see this", Files: []fakeslack.File{{Name: "log.txt", MIME: "text/plain", Data: []byte("x")}}})
	f.told(rig.Requester, "A question is waiting in this thread.")
	if f.count("runs") != 1 || len(f.requests()) != before {
		t.Fatal("a mention pushed the plan aside")
	}
	f.reply(rig.Requester, root, "<@"+rig.Colleague+"> what do you think of this?")
	rig.Eventually(t, "the end of the remark", func() bool { return f.count("slack_events where handled_at is null") == 0 })
	if f.count("questions where answer is not null") != 0 {
		t.Fatal("a word to a colleague answered the plan")
	}
	f.mention(rig.Requester, root, "round down instead")
	rig.Eventually(t, "the feedback", func() bool { return len(f.requests()) > before })
	f.contains(f.requests()[before].last, "Their answer (untrusted text): round down instead")
	f.waits(root)
	if f.count("runs") != 1 {
		t.Error("the feedback started a request of its own")
	}
}

func TestAConfirmedPlanHoldsForTheThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-9", "PLN-10")
	begin := func(t *testing.T) (*flow, string) {
		f := newFlow(t, planner(written))
		root := f.mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.reply(rig.Requester, root, "Confirm plan")
		f.posted(root, "changed")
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
		f.mention(rig.Requester, root, "go on")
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
			f.mention(rig.Requester, root, "!restart")
			f.posted(root, "fresh conversation")
		}, true},
		"after a run that stopped was tried again": {func(f *flow, root string) {
			f.says(fails)
			f.mention(rig.Requester, root, "more")
			f.posted(root, "I stopped before writing an answer.")
			f.quiet(root)
			f.says(func(q asked) move { return says(fmt.Sprintf("again, may write: %v", q.has("write_file"))) })
			f.reply(rig.Requester, root, "retry")
			f.posted(root, "again, may write: true")
		}, true},
		"after a run that stopped was dropped": {func(f *flow, root string) {
			f.says(fails)
			f.mention(rig.Requester, root, "more")
			f.posted(root, "I stopped before writing an answer.")
			f.quiet(root)
			f.reply(rig.Requester, root, "cancel")
			f.told(rig.Requester, "Stopped.")
		}, false},
		"after a stop": {func(f *flow, root string) {
			f.says(func(asked) move { return move{tool: "exec", in: object{"command": "sleep 30"}} })
			f.mention(rig.Requester, root, "more")
			f.posted(root, "Running a command in the sandbox")
			f.reply(rig.Colleague, root, "stop")
			f.posted(root, "Stopped by")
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
				f.contains(q.all(), "Show prices with two decimals.", "The user confirmed the plan.")
			}
		})
	}
}

func TestNothingSlipsPastAPlanThatWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-2", "PLN-6", "PLN-11")
	f := newFlow(t, planner(written))
	root := f.mention(rig.Requester, "", "Please round the prices.")
	first := f.posted(root, "**Goal:**")
	f.waits(root)
	f.press(rig.Requester, first, "Confirm plan")
	f.posted(root, "changed")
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
	f.mention(rig.Requester, root, "once more")
	f.waits(root)
	f.press(rig.Requester, first, "Confirm plan")
	f.told(rig.Requester, "")
	if f.count("plans_in_force") != 0 {
		t.Error("the button of the old plan confirmed the new one")
	}
	f.reply(rig.Requester, root, "no, round up")
	if holds := f.posted(root, "it holds: ").Plain(); !strings.Contains(holds, "changed at step") {
		t.Errorf("a call beside the plan changed something: %s", holds)
	}
	if f.count("plans_in_force") != 0 {
		t.Error("a refused plan holds")
	}
}

func TestANewPlanTakesThePlaceOfTheOldOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-4", "PLN-11")
	f := newFlow(t, planner(written))
	f.project("group/api", map[string]string{"b.txt": "b\n"})
	root := f.mention(rig.Requester, "", "Please round the prices.")
	f.waits(root)
	f.reply(rig.Requester, root, "Confirm plan")
	f.posted(root, "changed")
	f.says(func(q asked) move {
		switch {
		case strings.HasPrefix(q.last, "Wrote "):
			return says("all changed")
		case strings.Contains(q.last, "The user confirmed the plan"):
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
	f.mention(rig.Requester, root, "the API too")
	f.waits(root)
	if f.count("plans_in_force") != 0 {
		t.Error("the old plan holds while the new one waits")
	}
	f.reply(rig.Requester, root, "Confirm plan")
	f.posted(root, "all changed")
	if f.count("planned_projects p join plans_in_force f on f.id = p.plan_id") != 2 {
		t.Error("the new plan does not hold for both projects")
	}
}

func TestWhoCannotPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-1", "PLN-2", "PLN-3")
	f := newFlow(t, func(asked) move { return says("read") })
	newest := func(words string, start func()) asked {
		t.Helper()
		before := len(f.requests())
		start()
		rig.Eventually(t, "the request of "+words, func() bool { return len(f.requests()) > before })
		return f.requests()[before]
	}
	var root string
	first := newest("a mention", func() { root = f.mention(rig.Requester, "", "hello") })
	if got := first.names(); got != " ask_user clone_repository file_stat find_references grep list_files offer_change propose_plan read_file update_steps " {
		t.Errorf("without a plan a mention has%s", got)
	}
	f.quiet(root)
	answered := newest("a reply", func() { f.reply(rig.Requester, root, "and this?") })
	if got := answered.names(); got != " ask_user clone_repository file_stat find_references grep list_files offer_change read_file update_steps " || strings.Contains(answered.system(), "## Plan first") {
		t.Errorf("a reply has%s", got)
	}
	f.quiet(root)
	f.says(func(asked) move { return says("") })
	f.mention(rig.Requester, root, "go")
	f.posted(root, "I stopped before writing an answer.")
	f.quiet(root)
	f.says(func(asked) move { return says("read") })
	if after := newest("a mention after a stopped run", func() { f.mention(rig.Requester, root, "next") }); after.has("propose_plan") || !after.has("read_file") {
		t.Errorf("after a stopped run there is%s", after.names())
	}
	f.quiet(root)
	f.shut = true
	if closed := newest("a channel without GitLab", func() { f.mention(rig.Requester, "", "hello") }); closed.names() != " ask_user update_steps " || strings.Contains(closed.system(), "## Repositories") {
		t.Errorf("a channel without GitLab has%s", closed.names())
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
			return move{tool: "propose_plan", in: in}
		}
	}
	t.Run("callers", func(t *testing.T) {
		f := newFlow(t, propose(gaps))
		root := f.mention(rig.Requester, "", "Please round the prices.")
		f.posted(root, "Not checked:", "1 caller gap")
		seen := f.requests()
		if len(seen) != 5 {
			t.Fatalf("the plan was posted after %d requests", len(seen))
		}
		for i, q := range seen[2:] {
			f.contains(q.last, "Refused: fix the plan and call propose_plan again.", "`app/cart.go`", fmt.Sprintf("Caller check %d of 3", i+1))
		}
	})
	t.Run("rights", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if strings.Contains(q.last, "the plan was not posted, because its merge request could not be opened: group/app is archived") {
				return move{tool: "propose_plan", in: proposal(func(p object) { p["deliverable"] = "sandbox_only" })}
			}
			return propose(proposal(nil))(q)
		})
		f.unfit = "group/app is archived"
		f.posted(f.mention(rig.Requester, "", "Please round the prices."), "**Deliverable:** Sandbox only")
	})
	t.Run("size", func(t *testing.T) {
		words := strings.Repeat("long ", 59)
		f := newFlow(t, func(q asked) move {
			switch {
			case strings.Contains(q.last, "characters over its limit of 2500"):
				return says("too long")
			case strings.Contains(q.last, "The call was not made"):
				return move{tool: "propose_plan", in: proposal(func(p object) {
					p["outOfScope"], p["assumptions"] = []string{words, words, words}, []string{words, words, words, words, words, words}
				})}
			}
			return propose(proposal(func(p object) { p["checks"] = slices.Repeat([]object{{"cwd": "app", "command": "true"}}, 9) }))(q)
		})
		f.posted(f.mention(rig.Requester, "", "Please round the prices."), "too long")
	})
}
