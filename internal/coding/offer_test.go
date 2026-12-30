//go:build linux

package coding_test

import (
	"context"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"

	"lumi/e2e/fakegit"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const fix = "Price rounds down in `group/app`. Round it to cents in `price.go`."

func suggests(q asked) move {
	if q.step == 0 {
		return move{tool: "offer_change"}
	}
	return says(fix)
}

func suggested(t *testing.T) (f *flow, root string, answer fakeslack.Message) {
	t.Helper()
	f = newFlow(t, suggests)
	root = f.Mention(rig.Requester, "", "Why is the price wrong?")
	answer = f.Posted(root, "Price rounds down")
	f.quiet(root)
	return f, root, answer
}

func offers(m fakeslack.Message) bool {
	return slices.ContainsFunc(m.Buttons(), func(b fakeslack.Button) bool { return b.Text == "Create MR" })
}

func TestAColleagueStartsTheChangeOfAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-22", "PLN-23", "PLN-24", "PLN-25")
	f, root, answer := suggested(t)
	if q := f.requests()[1]; !strings.Contains(q.last, "The answer gets a Create MR button.") {
		t.Errorf("the model reads %q", q.last)
	}
	f.Say(rig.Colleague, root, amongPeople+"Mind the tax, too.")
	f.says(planner(written))
	before := len(f.requests())
	f.Press(rig.Colleague, answer, "Create MR")
	f.Press(rig.Colleague, answer, "Create MR")
	rig.Eventually(t, "the run of the press", func() bool { return f.count("runs") == 2 })
	f.Press(rig.Requester, answer, "Create MR")
	plan := f.Posted(root, "**Goal:** Show prices with two decimals.")
	if first := strings.TrimSpace(plan.Text); !strings.HasPrefix(first, "<@"+rig.Colleague+"> pressed Create MR and can confirm or change this plan.") {
		t.Errorf("the plan begins with %q", first)
	}
	f.Told(rig.Requester, "Create MR was already pressed for this answer.")
	f.contains(f.requests()[before].all(), "<offered-answer>\n"+fix+"\n</offered-answer>", "The press confirms no plan.", "Mind the tax, too.", "Requester: <@"+rig.Colleague+">")
	f.waits(root)
	f.Press(rig.Requester, plan, "Confirm plan")
	f.Told(rig.Requester, "Only the person who asked can answer this question.")
	f.Press(rig.Colleague, plan, "Confirm plan")
	f.Posted(root, "changed")
	f.quiet(root)
	f.Press(rig.Colleague, answer, "Create MR")
	f.Told(rig.Colleague, "Create MR was already pressed for this answer.")
	if n := f.count("runs"); n != 2 {
		t.Errorf("the answer started %d runs, want one", n-1)
	}
	f.says(suggests)
	f.Mention(rig.Requester, root, "and now?")
	rig.Eventually(t, "the second answer", func() bool { return f.count("runs where outcome = 'answer'") == 3 })
	f.quiet(root)
	if own := f.Own(root); offers(own[len(own)-1]) {
		t.Error("a thread with a confirmed plan offers another change")
	}
}

func TestAReplyIsOfferedAChangeToo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-22", "PLN-24")
	f := newFlow(t, func(asked) move { return says("hello") })
	root := f.Mention(rig.Requester, "", "hi")
	f.Posted(root, "hello")
	f.quiet(root)
	f.says(suggests)
	f.Say(rig.Requester, root, "Why is the price wrong?")
	answer := f.Posted(root, "Price rounds down")
	f.quiet(root)
	f.says(planner(written))
	f.Press(rig.Requester, answer, "Create MR")
	if plan := f.Posted(root, "**Goal:** Show prices with two decimals."); strings.Contains(plan.Text, "pressed Create MR") {
		t.Errorf("the requester's own plan begins with %q", plan.Text)
	}
}

func TestAnAnswerToAnAlertThatWentBackKeepsItsButton(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-22", "REP-50")
	const app = "B0E2EALERT"
	for name, second := range map[string]string{"the second answer": "**Action needed: shop team.** " + fix, "the first answer": ""} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, func(q asked) move {
				if q.step == 2 {
					return says(second)
				}
				return suggests(q)
			})
			_, err := f.Settings.SaveTrustedBots(context.Background(), rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: app, Channels: []string{rig.Channel}}})
			f.Must(err)
			f.Must(rig.Choose(context.Background(), f.Settings, rig.Channel, func(c *settings.Choices) { c.NewThreads = true }))
			root := f.Slack.Send(fakeslack.Draft{BotID: app, BotName: "Alerts", Channel: rig.Channel, Text: "The price is wrong"})
			answer := f.Posted(root, "Price rounds down")
			f.quiet(root)
			n := 0
			for _, q := range f.requests() {
				if strings.Contains(llm.JoinText(q.Messages[0].Blocks), "The price is wrong") {
					n++
				}
			}
			if n != 3 || !offers(answer) || strings.Contains(answer.Plain(), "Action needed") != (second != "") {
				t.Fatalf("%d requests, Create MR is offered: %v, posted %q", n, offers(answer), answer.Plain())
			}
			f.says(planner(written))
			f.Press(rig.Colleague, answer, "Create MR")
			f.Posted(root, "**Goal:** Show prices with two decimals.")
		})
	}
}

func TestAPressThatStartsNothingSaysWhy(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-26")
	f, root, answer := suggested(t)
	held := make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	refuses := func(words string) {
		t.Helper()
		f.Press(rig.Colleague, answer, "Create MR")
		f.Told(rig.Colleague, words)
		if f.count("runs where kind = 'change'") != 0 {
			t.Fatalf("%s, and a run started", words)
		}
	}
	f.connect("")
	refuses("I can’t create merge requests in this channel at the moment.")
	f.connect(f.gitlab)
	f.says(func(asked) move { <-held; return move{tool: "ask_user", in: object{"question": "Which currency?"}} })
	f.Mention(rig.Requester, root, "one more thing")
	rig.Eventually(t, "the run", func() bool { return f.count("runs where state = 'working'") == 1 })
	refuses("I’m still working in this thread.")
	release()
	f.waits(root)
	refuses("A question or plan in this thread still waits for an answer.")
	f.says(func(asked) move { return says("") })
	f.Say(rig.Requester, root, "euro")
	f.Posted(root, "I stopped before writing an answer.")
	f.quiet(root)
	refuses("An earlier request in this thread stopped without an answer.")
	f.Say(rig.Requester, root, "cancel")
	f.Told(rig.Requester, "Stopped.")
	f.says(planner(written))
	f.Press(rig.Colleague, answer, "Create MR")
	f.waits(root)
}

func TestATokenThatOnlyReadsOffersNoChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-22")
	f := newFlow(t, suggests)
	f.hub.SetToken(fakegit.Password, "read_api", "read_repository")
	root := f.Mention(rig.Requester, "", "Why is the price wrong?")
	if offers(f.Posted(root, "Price rounds down")) {
		t.Error("the answer offers a change that nobody can publish")
	}
	if q := f.requests()[1]; !strings.Contains(q.last, "No button: this thread or channel can’t take a new merge request now.") {
		t.Errorf("the model reads %q", q.last)
	}
	f.quiet(root)
	f.hub.SetFault(silent)
	root = f.Mention(rig.Requester, "", "And why this one?")
	answer := f.Posted(root, "Price rounds down")
	if !offers(answer) {
		t.Fatal("no change is offered although nothing is known against the token")
	}
	f.quiet(root)
	f.hub.SetFault(nil)
	f.says(planner(written))
	f.Press(rig.Colleague, answer, "Create MR")
	f.Posted(root, "not planned: the plan was not posted, because its merge request could not be opened: the access token of this channel's GitLab connection lacks the scope api")
}

func TestAUsedUpBudgetStartsNoWorkOnCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-8", "BUD-9", "BUD-17")
	const spent = "This channel has used its monthly budget."
	f, root, answer := suggested(t)
	budget := func(usd string) {
		t.Helper()
		_, err := f.Settings.SetBudget(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, usd, nil)
		f.Must(err)
	}
	notes := func(n int) {
		t.Helper()
		rig.Eventually(t, "a private note about the budget", func() bool {
			told := f.Slack.Ephemerals(rig.Colleague)
			return len(told) == n && strings.HasPrefix(told[n-1].Plain(), spent)
		})
	}
	f.says(planner(written))
	budget("0")
	f.Press(rig.Colleague, answer, "Create MR")
	notes(1)
	if f.count("runs") != 1 {
		t.Fatal("Create MR started a run without budget")
	}
	budget("")
	f.Press(rig.Colleague, answer, "Create MR")
	plan := f.Posted(root, "**Goal:** Show prices with two decimals.")
	f.waits(root)

	before := len(f.requests())
	budget("0")
	f.Press(rig.Colleague, plan, "Confirm plan")
	f.quiet(root)
	if f.count("questions where answer is not null") != 0 {
		t.Fatal("the button confirmed the plan without budget")
	}
	notes(2)
	f.Mention(rig.Colleague, root, "Confirm plan")
	f.Posted(root, spent)
	f.quiet(root)
	f.waits(root)
	if len(f.requests()) != before {
		t.Fatal("a message confirmed the plan without budget")
	}
	budget("1")
	f.Press(rig.Colleague, plan, "Confirm plan")
	f.Posted(root, "changed")
}

func TestWhichAnswersOfferNoChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-27")
	t.Run("plan", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if q.step == 0 {
				return move{tool: "offer_change"}
			}
			return planner(func(asked) move { return says("changed") })(asked{Request: q.Request, last: q.last, step: q.step - 1})
		})
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.says(func(asked) move { return says("no plan then") })
		f.Say(rig.Requester, root, "never mind")
		if offers(f.Posted(root, "no plan then")) {
			t.Error("the answer of a run that planned offers a change")
		}
	})
	t.Run("file", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if q.step == 0 {
				return move{tool: "offer_change"}
			}
			return says(strings.Repeat("A long answer. ", 1500))
		})
		f.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method == "files.getUploadURLExternal" {
				return &fakeslack.Fault{Error: "missing_scope"}
			}
			return nil
		})
		answer := f.Posted(f.Mention(rig.Requester, "", "Why?"), "A long answer.")
		if offers(answer) {
			t.Error("an answer that nobody can read whole offers its change")
		}
		if buttons := answer.Buttons(); len(buttons) != 2 || buttons[1].Text != "Not helpful" {
			t.Errorf("an answer without its file has the buttons %v", buttons)
		}
	})
}

func TestAMutedThreadTakesAPress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-29", "PLN-23")
	f, root, answer := suggested(t)
	f.Mention(rig.Requester, root, "!mute")
	f.Posted(root, "Muted in this thread")
	f.says(planner(written))
	f.Press(rig.Colleague, answer, "Create MR")
	f.Posted(root, "**Goal:** Show prices with two decimals.")
	if f.count("conversations where muted") != 1 {
		t.Error("the press ended the mute")
	}
}

func TestAnAppProposesNoPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-29", "REP-33")
	const app = "B0E2EALERT"
	for name, plans := range map[string]string{"one model": "", "a planning model": "opus"} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, suggests)
			f.models("sonnet", plans, "")
			_, err := f.Settings.SaveTrustedBots(context.Background(), rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: app, Channels: []string{rig.Channel}}})
			f.Must(err)
			says := func(thread, text string) string {
				return f.Slack.Send(fakeslack.Draft{BotID: app, BotName: "Alerts", Channel: rig.Channel, Thread: thread, Text: "<@" + fakeslack.BotUser + "> " + text})
			}
			root := says("", "the price is wrong")
			answer := f.Posted(root, "Price rounds down")
			f.quiet(root)
			if q := f.requests()[0]; q.model != "sonnet" || q.has("propose_plan") || q.has("route_to_coding") || !q.has("read_file") || strings.Contains(q.system(), "## Plan first") {
				t.Errorf("the request of an app goes to %s with%s", q.model, q.names())
			}
			f.says(planner(written))
			f.Press(rig.Colleague, answer, "Create MR")
			f.waits(root)
			f.Say(rig.Colleague, root, "Confirm plan")
			f.Posted(root, "changed")
			f.quiet(root)
			before := len(f.requests())
			says(root, "and the tax")
			rig.Eventually(t, "the second request of the app", func() bool { return len(f.requests()) > before })
			if q := f.requests()[before]; !q.has("write_file") || q.has("propose_plan") {
				t.Errorf("with a confirmed plan an app has%s", q.names())
			}
		})
	}
}

func TestNobodyAskedForCode(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-30")
	b := newBench(t)
	for _, c := range []struct {
		planned bool
		kind    string
		want    string
	}{
		{true, run.Alert, ""}, {true, run.FollowUp, ""}, {true, run.Schedule, ""}, {true, run.Webhook, ""},
		{false, run.Alert, "offer_change"}, {false, run.FollowUp, ""}, {false, run.Schedule, ""}, {false, run.Webhook, ""},
	} {
		if !c.planned {
			b.exec("update plans set confirmed_at = null")
		}
		b.run.Kind = c.kind
		offered, err := b.svc.Offer(t.Context(), b.run, channel)
		b.Must(err)
		var names []string
		for _, one := range offered.Tools {
			names = append(names, one.Name)
		}
		if got := strings.Join(names, " "); got != c.want || len(offered.System) != 0 {
			t.Errorf("with a plan %v, %s has the tools %q and the instructions %q", c.planned, c.kind, got, offered.System)
		}
		stage, err := b.svc.Stage(run.WithSandbox)(t.Context(), b.run, channel)
		b.Must(err)
		if stage.Coding || (stage.Begins != nil) != c.planned {
			t.Errorf("with a plan %v, %s has the stage %+v", c.planned, c.kind, stage)
		}
	}
}

func TestAThreadThatWorksOnCodeIsNotAnsweredAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FBK-8")
	for name, plans := range map[string]string{"planned": "", "handed over": "opus"} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, func(asked) move { return says("hello") })
			f.models("sonnet", plans, "")
			root := f.Mention(rig.Requester, "", "hi")
			first := f.Posted(root, "hello")
			f.quiet(root)
			if got := f.unhelpful(rig.Requester, first); !strings.Contains(got.Plain(), "Want me to try again?") || len(got.Buttons()) == 0 {
				t.Fatalf("an answer without code gives %q", got.Plain())
			}
			f.says(func(q asked) move {
				switch {
				case q.has("route_to_coding"):
					return move{tool: "route_to_coding"}
				case plans != "":
					return says("changed")
				}
				return planner(written)(q)
			})
			f.Mention(rig.Requester, root, "Please round the prices.")
			if plans == "" {
				f.waits(root)
				f.Say(rig.Requester, root, "Confirm plan")
			}
			answer := f.Posted(root, "changed")
			f.quiet(root)
			if got := f.unhelpful(rig.Requester, answer); got.Plain() != "Thanks, your feedback was saved." || len(got.Buttons()) != 0 {
				t.Errorf("an answer about code gives %q", got.Plain())
			}
		})
	}
}
