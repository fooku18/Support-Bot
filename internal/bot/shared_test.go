package bot_test

import (
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func TestInAChannelSharedLaterPeopleReadWhoCanTurnItOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-11")
	for what, act := range map[string]func(b *bench, root string, notice fakeslack.Message){
		"a mention": func(b *bench, root string, _ fakeslack.Message) { b.mention(rig.Requester, root, "STUB_REPLY second") },
		"a button":  func(b *bench, _ string, notice fakeslack.Message) { b.press(rig.Requester, notice, "Try again") },
	} {
		t.Run(what, func(t *testing.T) {
			b := newBench(t)
			root := b.mention(rig.Requester, "", "STUB_LENGTH")
			notice := b.posted(root, "Press Try again")
			b.until(root, "done")
			b.Slack.SetShared(rig.Channel, true)
			b.Clock.Advance(time.Minute)
			act(b, root, notice)
			b.told(rig.Requester, "This channel is shared beyond this workspace", "until an administrator of this workspace turns me on")
			b.never("it answered in a shared channel", func() bool { return len(b.Own(root)) != 1 || len(b.model.Requests()) != tries })
		})
	}
}

func TestATrustedBotIsNotServedInAnUnconfirmedChannelEither(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-11")
	b := newBench(t)
	b.trust(alerts)
	b.Slack.SetShared(rig.Channel, true)
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> STUB_REPLY for the app")
	b.handled()
	b.never("it answered in a shared channel", func() bool { return len(b.Own(root)) > 0 || len(b.model.Requests()) > 0 })
}
