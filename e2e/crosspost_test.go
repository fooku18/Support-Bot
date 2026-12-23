package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestACrossPostAcrossARestart(t *testing.T) {
	spec.Covers(t, "XPO-2", "XPO-10")
	t.Parallel()
	w := world.New(t)
	source, user := w.Channel("alerts")
	target, _ := w.Channel("incidents")
	const private = "C0E2EC0900"
	w.Slack.AddChannel(fakeslack.Channel{ID: private, Name: "closed", Private: true, Members: []string{fakeslack.BotUser, user}})
	if err := w.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: private, Name: "closed", Private: true}); err != nil {
		t.Fatal(err)
	}
	offered := func(channel, root string, answers int) bool {
		t.Helper()
		w.Await(channel, root, answers)
		all := w.Model.Requests()
		last := all[len(all)-1]
		if last.HasTool("slack_cross_post") != last.HasTool("slack_member_channels") {
			t.Error("the model has one of the two tools")
		}
		return last.HasTool("slack_cross_post")
	}
	p := w.Start()
	if root := w.Say(source, user, "", "hello"); offered(source, root, 1) {
		t.Error("the model has the tool before an administrator turned it on")
	}
	if _, err := w.Settings.SetCrossPost(t.Context(), rig.Actor, fakeslack.TeamID, true); err != nil {
		t.Fatal(err)
	}
	if root := w.Say(private, user, "", "hello"); offered(private, root, 1) {
		t.Error("the model has the tool in a private channel")
	}
	root := w.Say(source, user, "", "hello")
	if !offered(source, root, 1) {
		t.Error("the model lacks the tool")
	}
	w.Slack.Send(fakeslack.Draft{User: user, Channel: source, Thread: root, Text: "thanks"})
	if offered(source, root, 2) {
		t.Error("the model has the tool in a request without a mention")
	}

	w.Say(source, user, root, "Tell <#"+target+">.\nSTUB_TOOL slack_cross_post {\"channels\":[\"<#"+target+">\"],\"text\":\"Orders fail.\"}")
	card := func() (found fakeslack.Message) {
		for _, m := range w.Slack.Thread(source, root) {
			if m.MetadataType() == "lumi_question" {
				found = m
			}
		}
		return found
	}
	p.Until("the card", func() bool { return len(card().Buttons()) == 2 })
	p.Kill()
	p = w.Start()
	w.Slack.Click(user, source, card().TS, card().Buttons()[0])
	posts := func() (out []string) {
		for _, m := range w.Slack.Channel(target) {
			if m.FromApp() {
				out = append(out, m.TS)
			}
		}
		return out
	}
	p.Until("the post", func() bool { return len(posts()) > 0 })
	if text := w.Await(source, root, 3)[2].Plain(); !strings.Contains(text, fakeslack.Permalink(target, posts()[0], "")) {
		t.Errorf("answer: %s", text)
	}
	if n := len(posts()); n != 1 {
		t.Errorf("%d posts", n)
	}

	root = w.Say(source, user, "", "Tell the others.\nSTUB_TOOL slack_cross_post {\"channels\":[\"the incidents\"],\"text\":\"Orders fail.\"}")
	if text := w.Await(source, root, 1)[0].Plain(); !strings.Contains(text, "pick it with Slack’s #channel autocomplete") {
		t.Errorf("a name that no channel has: %s", text)
	}
	root = w.Say(source, user, "", "Tell the others.\nSTUB_TOOL slack_cross_post {\"channels\":[\"Incidents\"],\"text\":\"Orders fail.\"}")
	p.Until("the offer", func() bool { return len(card().Buttons()) == 1 })
	w.Slack.Click(user, source, card().TS, card().Buttons()[0])
	if text := w.Await(source, root, 1)[0].Plain(); !strings.Contains(text, `"candidates":[{"channel":"<#`+target+`>","label":"#incidents"}],"answer":"#incidents"`) || len(posts()) != 1 {
		t.Errorf("after the choice there are %d posts and the model reads %s", len(posts()), text)
	}
}
