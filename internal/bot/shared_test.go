package bot_test

import (
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func TestAMentionInAChannelSharedLaterSaysWhoCanTurnItOn(t *testing.T) {
	spec.Covers(t, "ACC-11")
	b := newBench(t)
	root := b.mention(rig.Requester, "", "STUB_REPLY first")
	b.posted(root, "first")
	b.until(root, "done")
	b.Slack.SetShared(rig.Channel, true)
	b.Clock.Advance(time.Minute)
	b.mention(rig.Requester, root, "STUB_REPLY second")
	b.told(rig.Requester, "This channel is shared beyond this workspace", "until an administrator of this workspace turns me on")
	b.never("it answered in a shared channel", func() bool { return len(b.Own(root)) != 1 })
}

func TestATrustedBotIsNotServedInAnUnconfirmedChannelEither(t *testing.T) {
	spec.Covers(t, "ACC-11")
	b := newBench(t)
	b.trust(alerts)
	b.Slack.SetShared(rig.Channel, true)
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> STUB_REPLY for the app")
	b.handled()
	b.never("it answered in a shared channel", func() bool { return len(b.Own(root)) > 0 || len(b.model.Requests()) > 0 })
}
