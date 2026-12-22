//go:build linux

package coding_test

import (
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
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
	root = f.mention(rig.Requester, "", "Why is the price wrong?")
	answer = f.posted(root, "Price rounds down")
	f.quiet(root)
	return f, root, answer
}

func offers(m fakeslack.Message) bool {
	return slices.ContainsFunc(m.Buttons(), func(b fakeslack.Button) bool { return b.Text == "Create MR" })
}

func TestAColleagueStartsTheChangeOfAnAnswer(t *testing.T) {
	spec.Covers(t, "PLN-22", "PLN-23", "PLN-24", "PLN-25")
	f, root, answer := suggested(t)
	if q := f.requests()[1]; !strings.Contains(q.last, "The answer gets a Create MR button.") {
		t.Errorf("the model reads %q", q.last)
	}
	f.reply(rig.Colleague, root, "Mind the tax, too.")
	f.exec("update conversations set muted = true")
	f.says(planner(written))
	before := len(f.requests())
	f.press(rig.Colleague, answer, "Create MR")
	f.press(rig.Colleague, answer, "Create MR")
	rig.Eventually(t, "the run of the press", func() bool { return f.count("runs") == 2 })
	f.press(rig.Requester, answer, "Create MR")
	plan := f.posted(root, "**Goal:** Show prices with two decimals.")
	if first := strings.TrimSpace(plan.Text); !strings.HasPrefix(first, "<@"+rig.Colleague+"> pressed Create MR and can confirm or change this plan.") {
		t.Errorf("the plan begins with %q", first)
	}
	f.told(rig.Requester, "Create MR was already pressed for this answer.")
	f.contains(f.requests()[before].all(), "<offered-answer>\n"+fix+"\n</offered-answer>", "The press confirms no plan.", "Mind the tax, too.", "Requester: <@"+rig.Colleague+">")
	f.waits(root)
	f.press(rig.Requester, plan, "Confirm plan")
	f.told(rig.Requester, "Only the person who asked can answer this question.")
	f.press(rig.Colleague, plan, "Confirm plan")
	f.posted(root, "changed")
	f.quiet(root)
	f.press(rig.Colleague, answer, "Create MR")
	f.told(rig.Colleague, "Create MR was already pressed for this answer.")
	if n := f.count("runs"); n != 2 {
		t.Errorf("the answer started %d runs, want one", n-1)
	}
	f.says(suggests)
	f.mention(rig.Requester, root, "and now?")
	rig.Eventually(t, "the second answer", func() bool { return f.count("runs where outcome = 'answer'") == 3 })
	if own := f.Own(root); offers(own[len(own)-1]) {
		t.Error("a thread with a confirmed plan offers another change")
	}
}

func TestAReplyIsOfferedAChangeToo(t *testing.T) {
	spec.Covers(t, "PLN-22", "PLN-24")
	f := newFlow(t, func(asked) move { return says("hello") })
	root := f.mention(rig.Requester, "", "hi")
	f.posted(root, "hello")
	f.quiet(root)
	f.says(suggests)
	f.reply(rig.Requester, root, "Why is the price wrong?")
	answer := f.posted(root, "Price rounds down")
	f.quiet(root)
	f.says(planner(written))
	f.press(rig.Requester, answer, "Create MR")
	if plan := f.posted(root, "**Goal:** Show prices with two decimals."); strings.Contains(plan.Text, "pressed Create MR") {
		t.Errorf("the requester's own plan begins with %q", plan.Text)
	}
}

func TestAPressThatStartsNothingSaysWhy(t *testing.T) {
	spec.Covers(t, "PLN-26")
	f, root, answer := suggested(t)
	held := make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	refuses := func(words string) {
		t.Helper()
		f.press(rig.Colleague, answer, "Create MR")
		f.told(rig.Colleague, words)
		if f.count("runs where kind = 'change'") != 0 {
			t.Fatalf("%s, and a run started", words)
		}
	}
	f.shut = true
	refuses("I can’t create merge requests in this channel at the moment.")
	f.shut = false
	f.says(func(asked) move { <-held; return move{tool: "ask_user", in: object{"question": "Which currency?"}} })
	f.mention(rig.Requester, root, "one more thing")
	rig.Eventually(t, "the run", func() bool { return f.count("runs where state = 'working'") == 1 })
	refuses("I’m still working in this thread.")
	release()
	f.waits(root)
	refuses("A question or plan in this thread still waits for an answer.")
	f.says(func(asked) move { return says("") })
	f.reply(rig.Requester, root, "euro")
	f.posted(root, "I stopped before writing an answer.")
	f.quiet(root)
	refuses("An earlier request in this thread stopped without an answer.")
	f.reply(rig.Requester, root, "cancel")
	f.told(rig.Requester, "Stopped.")
	f.says(planner(written))
	f.press(rig.Colleague, answer, "Create MR")
	f.waits(root)
}

func TestWhichAnswersOfferNoChange(t *testing.T) {
	spec.Covers(t, "PLN-27")
	t.Run("plan", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if q.step == 0 {
				return move{tool: "offer_change"}
			}
			return planner(func(asked) move { return says("changed") })(asked{Request: q.Request, last: q.last, step: q.step - 1})
		})
		root := f.mention(rig.Requester, "", "Please round the prices.")
		f.waits(root)
		f.says(func(asked) move { return says("no plan then") })
		f.reply(rig.Requester, root, "never mind")
		if offers(f.posted(root, "no plan then")) {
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
		if offers(f.posted(f.mention(rig.Requester, "", "Why?"), "A long answer.")) {
			t.Error("an answer that nobody can read whole offers its change")
		}
	})
}
