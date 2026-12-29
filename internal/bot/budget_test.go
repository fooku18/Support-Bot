package bot_test

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/spec"
)

const (
	channelSpent   = "This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget."
	workspaceSpent = "This workspace has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget."
)

func (b *bench) budget(channel, usd string) {
	b.T.Helper()
	_, err := b.Settings.SetBudget(context.Background(), rig.Actor, fakeslack.TeamID, channel, usd, nil)
	b.Must(err)
}

func (b *bench) runs() int {
	b.T.Helper()
	return b.Count("select count(*) from runs")
}

func (b *bench) refusedIn(thread, notice string, times, runs int) {
	b.T.Helper()
	refusals := func() (n int) {
		for _, m := range b.Own(thread) {
			if m.Text == notice {
				n++
			}
		}
		return n
	}
	rig.Eventually(b.T, "the refusal", func() bool { return refusals() >= times })
	b.never("the refusal came too often, or a run started", func() bool { return refusals() != times || b.runs() != runs })
}

func TestAUsedUpBudgetStartsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-8", "BUD-11")
	b := newBench(t)
	b.silentOn("dinner", 0)
	root := b.finished("one")
	b.budget("", "0")
	b.Mention(rig.Requester, root, "STUB_REPLY two")
	b.refusedIn(root, workspaceSpent, 1, 1)
	b.budget(rig.Channel, "0")
	b.Say(rig.Requester, root, "STUB_REPLY three")
	b.refusedIn(root, channelSpent, 1, 1)
	b.Say(rig.Requester, root, "What about dinner?")
	b.refusedIn(root, channelSpent, 1, 1)
	fresh := b.Mention(rig.Requester, "", "STUB_REPLY four")
	b.refusedIn(fresh, channelSpent, 1, 1)
	b.Say(rig.Requester, fresh, "Anybody?")
	b.refusedIn(fresh, channelSpent, 1, 1)
	b.answersNewMessages("")
	quiet := b.Say(rig.Colleague, "", "Who comes to dinner?")
	alert := b.Say(rig.Colleague, "", "STUB_REPLY five")
	b.refusedIn(alert, channelSpent, 1, 1)
	if own := b.Own(quiet); len(own) != 0 {
		t.Errorf("a message that is not for the bot is answered with %q", own[0].Text)
	}
	b.toldNothing()

	b.budget("", "")
	b.budget(rig.Channel, "0.01")
	b.Mention(rig.Requester, fresh, "STUB_REPLY six")
	b.Posted(fresh, "six")
	b.never("a refused request started later", func() bool { return b.runs() != 2 })
	_, err := b.DB.Exec(t.Context(), "update model_requests set usd = 0.005 where purpose = 'run'")
	b.Must(err)
	b.Mention(rig.Requester, fresh, "STUB_REPLY seven")
	b.refusedIn(fresh, channelSpent, 2, 2)
}

func TestABudgetRefusesAButtonPrivately(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-8", "BUD-9")
	b := newBench(t)
	b.climbs("high")
	root := b.finished("one")
	offer := b.offered(rig.Colleague, b.Own(root)[0], "wrong", "")
	cut := b.Mention(rig.Requester, "", "STUB_LENGTH")
	notice := b.Posted(cut, "Press Try again")
	b.until(cut, "done")
	b.budget(rig.Channel, "0")

	b.take(rig.Colleague, offer, "Try again")
	if note := b.Told(rig.Colleague, "monthly budget"); note.Text != channelSpent || note.ThreadTS != root {
		t.Errorf("told %q in %q", note.Text, note.ThreadTS)
	}
	b.Press(rig.Colleague, notice, "Try again")
	b.Told(rig.Colleague, "Only the person who asked can try this again.")
	b.Press(rig.Requester, notice, "Try again")
	if note := b.Told(rig.Requester, "monthly budget"); note.Text != channelSpent {
		t.Errorf("told %q", note.Text)
	}
	b.Say(rig.Requester, cut, "continue")
	b.refusedIn(cut, channelSpent, 1, 2)
	if n := len(b.Own(root)); n != 1 {
		t.Errorf("%d posts under the answer", n)
	}

	b.budget(rig.Channel, "")
	b.Press(rig.Requester, notice, "Try again")
	b.take(rig.Colleague, offer, "Try again")
	rig.Eventually(t, "both runs", func() bool { return b.runs() == 4 })
}

func TestARefusedForkPostsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-8", "BUD-9")
	b := newBench(t)
	root := b.finished("one")
	b.budget("", "0")
	b.Mention(rig.Colleague, root, "!fork STUB_REPLY two")
	if note := b.Told(rig.Colleague, "monthly budget"); note.Text != workspaceSpent || note.ThreadTS != root {
		t.Errorf("told %q in %q", note.Text, note.ThreadTS)
	}
	b.never("the fork posted something", func() bool { return len(b.forks()) != 0 || len(b.Own(root)) != 1 || b.runs() != 1 })
}

func TestAForkIsNotLeftWithoutItsRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-9")
	b := newBench(t)
	root := b.finished("one")
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			_, err := b.Settings.SetBudget(context.Background(), rig.Actor, fakeslack.TeamID, "", "0", nil)
			b.Must(err)
		}
		return nil
	})
	_, fork := b.forkOf(rig.Colleague, root, "STUB_REPLY two")
	b.answered(fork, "two")
}

func TestARefusalChangesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-9", "BUD-10")
	b := newBench(t)
	muted := b.finished("one")
	b.Mention(rig.Requester, muted, "!mute")
	b.Posted(muted, "Muted in this thread by")
	asked := b.Mention(rig.Requester, "", "STUB_ASK Which one? | a | b")
	b.until(asked, "waiting")
	held := b.Mention(rig.Requester, "", "STUB_HOLD 1\nSTUB_REPLY held")
	b.until(held, "working")
	waits := b.Mention(rig.Colleague, held, "STUB_REPLY waited")
	b.handled()
	b.budget(rig.Channel, "0")

	b.Mention(rig.Requester, muted, "STUB_REPLY two")
	b.refusedIn(muted, channelSpent, 1, 4)
	if n := b.Count("select count(*) from conversations where thread_ts = $1 and muted", muted); n != 1 {
		t.Error("a refused mention ended the silence of the thread")
	}
	b.Mention(rig.Colleague, asked, "STUB_REPLY three")
	b.refusedIn(asked, channelSpent, 1, 4)
	if got := b.state(asked); got != "waiting" {
		t.Errorf("a refused mention left the question %s", got)
	}
	b.Say(rig.Requester, asked, "a")
	b.Posted(asked, "STUB_ASK_RESULT")
	b.Posted(held, "held")
	b.Posted(held, "waited")
	b.until(waits, "done")
}

func TestABudgetAmongBots(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-14")
	b := newBench(t)
	b.trust(alerts)
	b.budget(rig.Channel, "0")
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> STUB_REPLY one")
	b.refusedIn(root, channelSpent, 1, 0)
	b.app(alerts, root, "<@"+fakeslack.BotUser+"> STUB_REPLY two")
	b.refusedIn(root, channelSpent, 1, 0)
	b.Mention(rig.Requester, root, "STUB_REPLY three")
	b.refusedIn(root, channelSpent, 2, 0)
}

func TestWhatIsMeantForTheBotIsStillDecided(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-15")
	b := newBench(t)
	root := b.finished("one")
	b.budget(rig.Channel, "0")
	b.Say(rig.Requester, root, "STUB_REPLY two")
	b.refusedIn(root, channelSpent, 1, 1)
	if n := len(b.decisions(1)); n != 1 {
		t.Errorf("%d decisions", n)
	}
	if n := b.Count("select count(*) from model_requests where purpose = 'decide' and channel_id = $1", rig.Channel); n != 1 {
		t.Errorf("%d decisions in the ledger", n)
	}
}

func TestAFloodOfAlertsWithoutBudget(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-15")
	b := newBench(t)
	b.trust(alerts)
	b.answersNewMessages("")
	root := b.finished("one")
	b.judged(28, 59*time.Minute)
	b.budget(rig.Channel, "0")
	first, second := b.app(alerts, "", "Checkout is down"), b.app(alerts, "", "Search is down")
	b.refusedIn(first, channelSpent, 1, 1)
	b.refusedIn(second, channelSpent, 1, 1)
	for _, ts := range []string{b.app(alerts, "", "Login is down"), b.Say(rig.Colleague, "", "STUB_REPLY is it down?")} {
		b.startsNothing(ts, "a new message after 30 decisions")
		if own := b.Own(ts); len(own) != 0 {
			t.Errorf("the thread of the 31st says %s", own[0].Plain())
		}
	}
	if n := len(b.decisions(2)); n != 2 {
		t.Errorf("%d decisions", n)
	}
	b.Say(rig.Requester, root, "STUB_REPLY two")
	b.refusedIn(root, channelSpent, 1, 1)
	b.refusedIn(b.Mention(rig.Colleague, "", "STUB_REPLY three"), channelSpent, 1, 1)
	b.budget(rig.Channel, "")
	b.Posted(b.app(alerts, "", "STUB_REPLY four"), "four")
}

func TestAReplyBelowARefusalThatSlackHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-8")
	b := newBench(t)
	b.answersNewMessages("")
	b.budget(rig.Channel, "0")
	hold := make(chan struct{})
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method != "chat.postMessage" {
			return nil
		}
		return &fakeslack.Fault{Hold: hold}
	})
	root := b.Say(rig.Requester, "", "STUB_REPLY one")
	rig.Eventually(t, "the refusal on its way", func() bool { return len(b.Slack.Calls("chat.postMessage")) == 1 })
	b.Say(rig.Colleague, root, "me too")
	rig.Eventually(t, "the handling of the reply", func() bool {
		return b.Slack.Unacknowledged() == 0 && b.Count("select count(*) from slack_events where handled_at is null") == 1
	})
	close(hold)
	b.refusedIn(root, channelSpent, 1, 0)
}

func TestOnlyWhatWouldStartIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-8", "BUD-10")
	b := newBench(t)
	root := b.finished("one")
	accept := func(key, kind string) (started bool, err error) {
		subject := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: root, User: rig.Requester, Source: root}
		err = b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
			_, started, err = run.Accept(t.Context(), tx, run.Start{Subject: subject, EventKey: key, Kind: kind, Text: "STUB_REPLY by itself"})
			return err
		})
		return started, err
	}
	if started, err := accept("first", run.Reply); err != nil || !started {
		t.Fatalf("with a budget: %v %v", started, err)
	}
	b.budget(rig.Channel, "0")
	if started, err := accept("first", run.Reply); err != nil || started {
		t.Errorf("the same start again: %v %v", started, err)
	}
	if _, err := accept("second", run.Reply); err == nil || err.Error() != channelSpent {
		t.Errorf("another start: %v", err)
	}
	b.Mention(rig.Requester, root, "!mute")
	b.Posted(root, "Muted in this thread by")
	if started, err := accept("second", run.Reply); err != nil || started {
		t.Errorf("in a muted thread: %v %v", started, err)
	}
}
