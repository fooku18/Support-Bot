package request_test

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	newOn      = "A new message in this channel can start a request without a mention if a person or an app trusted here wrote it."
	newOff     = "A new message in this channel starts a request only if it mentions you, because the setting for new messages is off."
	repliesOn  = "A reply in a thread you worked in can start a request without a mention."
	repliesOff = "A reply in a thread starts a request only if it mentions you, because the setting for replies is off; an answer to your open question needs no mention."
	decides    = "Usually a model decides first whether such a message needs you, and limits apply."
	unseen     = "These are the settings now. You cannot see why a particular message was skipped: name possible reasons, never one as the cause."
	trusted    = "The app that wrote the first message of this thread is trusted in this channel."
	untrusted  = "The app that wrote the first message of this thread is not trusted in this channel, so its messages start nothing."
	otherApp   = "B0E2EAPP01"
)

func (s shown) triggers() string {
	s.t.Helper()
	parts := strings.SplitN(s.text(), "\n\n", 3)
	if len(parts) != 3 || !strings.HasPrefix(parts[2], "why?") {
		s.t.Fatalf("the request: %s", s.text())
	}
	return parts[1]
}

func (b *bench) triggers(newThreads, replies bool) {
	b.T.Helper()
	b.Must(rig.Choose(b.T.Context(), b.Settings, rig.Channel, func(c *settings.Choices) { c.NewThreads, c.AutoReplies = newThreads, replies }))
}

func (b *bench) trust(bots ...settings.TrustedBot) {
	b.T.Helper()
	_, err := b.Settings.SaveTrustedBots(b.T.Context(), rig.Actor, fakeslack.TeamID, bots)
	b.Must(err)
}

func (b *bench) posted(bot string) string {
	return b.Slack.Send(fakeslack.Draft{BotID: bot, BotName: "Digest", Channel: rig.Channel, Text: "the weekly digest"})
}

func TestARequestSaysHowMessagesReachTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-20")
	b := newBench(t)
	root := b.say("", "the question")
	for _, c := range []struct {
		newThreads, replies bool
		want                string
	}{
		{true, true, newOn + " " + repliesOn + " " + decides + " " + unseen},
		{true, false, newOn + " " + repliesOff + " " + decides + " " + unseen},
		{false, true, newOff + " " + repliesOn + " " + decides + " " + unseen},
		{false, false, newOff + " " + repliesOff + " " + unseen},
	} {
		b.triggers(c.newThreads, c.replies)
		_, seen := b.ask(root, "why?")
		check(t, "how messages reach the bot", seen.triggers(), c.want)
	}
}

func TestARequestSaysWhetherTheAppOfItsThreadIsTrusted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-21")
	b := newBench(t)
	b.triggers(true, true)
	with := func(app string) string {
		return strings.Join(strings.Fields(newOn+" "+app+" "+repliesOn+" "+decides+" "+unseen), " ")
	}
	here := settings.TrustedBot{BotID: otherApp, Channels: []string{rig.Channel}}
	root := b.posted(otherApp)
	for _, c := range []struct {
		name string
		bots []settings.TrustedBot
		want string
	}{
		{"trusted here", []settings.TrustedBot{here}, trusted},
		{"withdrawn before a later request", nil, untrusted},
		{"trusted everywhere", []settings.TrustedBot{{BotID: otherApp, Everywhere: true}}, trusted},
		{"trusted elsewhere", []settings.TrustedBot{{BotID: otherApp, Channels: []string{another}}}, untrusted},
	} {
		b.trust(c.bots...)
		_, seen := b.ask(root, "why?")
		check(t, c.name, seen.triggers(), with(c.want))
		if strings.Contains(seen.triggers(), otherApp) {
			t.Errorf("%s: the ID of the app is in %s", c.name, seen.triggers())
		}
	}
	b.trust(here)
	b.triggers(false, true)
	_, seen := b.ask(root, "why?")
	check(t, "new messages off", seen.triggers(), newOff+" "+repliesOn+" "+decides+" "+unseen)
	b.triggers(true, true)

	_, seen = b.ask(b.say("", "from a person"), "why?")
	check(t, "a person", seen.triggers(), with(""))
	_, seen = b.ask(b.own("", "", "from the bot itself"), "why?")
	check(t, "the bot itself", seen.triggers(), with(""))
	gone := b.posted(otherApp)
	b.composer.Now = func() time.Time {
		b.Slack.Delete(rig.Channel, gone)
		return b.Clock.Now()
	}
	_, seen = b.ask(gone, "why?")
	check(t, "a deleted message", seen.triggers(), with(""))
}

func TestWithoutTheThreadARequestStillSaysHowMessagesReachTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-8", "CTX-20", "CTX-21")
	b := newBench(t)
	b.triggers(true, true)
	b.trust(settings.TrustedBot{BotID: otherApp, Everywhere: true})
	root := b.posted(otherApp)
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "conversations.replies" && p.Get("limit") == "200" {
			return &fakeslack.Fault{Error: "ratelimited_in_a_way"}
		}
		return nil
	})
	_, seen := b.ask(root, "why?")
	check(t, "without the thread", seen.triggers(), newOn+" "+repliesOn+" "+decides+" "+unseen)
	contains(t, seen.text(), "\n\nwhy?\n\nSlack did not give the thread of this request just now")
}
