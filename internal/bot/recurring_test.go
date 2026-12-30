package bot_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/spec"
)

const (
	proposal = "**Proposal: fix the cause.** The consumer is too small."
	lagTold  = lag + "\nSTUB_REPLY **No action needed.** It is read again.\nSTUB_REPLY " + proposal
)

func (b *bench) often(ts string, want int) {
	b.T.Helper()
	var got int
	b.Must(b.DB.QueryRow(b.T.Context(), "select times from alerts where source_ts = $1", ts).Scan(&got))
	if got != want {
		b.T.Errorf("the alert is counted as number %d, want %d", got, want)
	}
}

func (b *bench) saysHowOften(answer fakeslack.Message, times int) {
	b.T.Helper()
	line := fmt.Sprintf("\n\nCame %d times in 30 days.", times)
	if times == 0 && strings.Contains(answer.Text, "times in 30 days") || times > 0 && (strings.Count(answer.Text, line) != 1 || strings.Count(answer.Text, "Came ") != 1) {
		b.T.Errorf("the answer should say %d times:\n%s", times, answer.Text)
	}
}

func (b *bench) answerTo(ts string) fakeslack.Message {
	b.T.Helper()
	b.until(ts, "done")
	own := b.Own(ts)
	if len(own) != 1 {
		b.T.Fatalf("%d messages below the alert", len(own))
	}
	return own[0]
}

func (b *bench) lastRequest() string {
	all := b.model.Requests()
	return all[len(all)-1].AllText()
}

func TestAnAlertThatKeepsComingSaysHowOften(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-53", "REP-54", "REP-56", "REP-62")
	b := newAlertBench(t)
	first := b.app(alerts, "", lagTold)
	b.saysHowOften(b.answerTo(first), 0)
	for range 2 {
		b.passes(5 * time.Minute)
		b.getsLine(b.app(alerts, "", lagTold), analysisOf(first))
	}
	b.passes(time.Hour)
	last := b.app(alerts, "", lagTold)
	answer := b.answerTo(last)
	b.saysHowOften(answer, 4)
	if !strings.Contains(answer.Text, proposal+"\n\nCame 4 times in 30 days.") || len(b.model.Requests()) != 2 {
		t.Errorf("%d requests, the answer:\n%s", len(b.model.Requests()), answer.Text)
	}
	since := b.Clock.Now().Add(-70 * time.Minute).UTC().Format("2006-01-02 15:")
	link := "<" + fakeslack.Permalink(rig.Channel, b.Own(first)[0].TS, first) + ">"
	for _, want := range []string{"This alert came 4 times in this channel since " + since, "Earlier analyses: " + link + ". Leads to test, not findings to repeat."} {
		if !strings.Contains(b.lastRequest(), want) {
			t.Errorf("the request lacks %q:\n%s", want, b.lastRequest())
		}
	}
}

func TestTheThirdAlertInADayHasCountAndProposal(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-53", "REP-58")
	b := newAlertBench(t)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "This alert came 3 times in this channel since ") {
			return fakemodel.Text("**No action needed.** It is read again.\n" + proposal)
		}
		return fakemodel.Text("**No action needed.** It is read again.")
	})
	for n, want := range []string{"", "", "\n" + proposal + "\n\nCame 3 times in 30 days."} {
		if got := b.answerTo(b.app(alerts, "", lag)).Text; got != "**No action needed.** It is read again."+want {
			t.Errorf("the answer to alert %d:\n%s", n+1, got)
		}
		b.passes(3 * time.Hour)
	}
	if n := len(b.model.Requests()); n != 3 {
		t.Errorf("%d requests for three alerts", n)
	}
}

func TestWhichAlertsCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-54")
	const elsewhere = "C0E2EC0077"
	b := newAlertBench(t)
	b.Slack.AddChannel(fakeslack.Channel{ID: elsewhere, Name: "elsewhere", Members: []string{fakeslack.BotUser, rig.Requester}})
	b.Must(rig.TurnOn(t.Context(), b.Settings, elsewhere, "elsewhere"))
	for _, sql := range []string{"update channels set new_threads = true where channel_id = $1", "update trusted_bots set channels = channels || $1::text"} {
		_, err := b.DB.Exec(t.Context(), sql, elsewhere)
		b.Must(err)
	}
	next := func(want int) string {
		t.Helper()
		b.passes(2 * time.Hour)
		ts := b.analysed(lagTold)
		b.often(ts, want)
		return ts
	}
	next(1)
	b.analysed("[P1] Another thing happens")
	b.until(b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Alerts", Channel: elsewhere, Text: lag}), "done")
	gone := next(2)
	b.Slack.Delete(rig.Channel, gone)
	b.handled()
	b.passes(2 * time.Hour)
	failed := b.app(alerts, "", lag+"\nSTUB_LENGTH")
	b.Posted(failed, "Press Try again")
	b.until(failed, "done")
	b.often(failed, 2)
	stopped := b.app(alerts, "", lag+"\nSTUB_HOLD 60")
	b.until(stopped, "working")
	b.Mention(rig.Requester, stopped, "stop")
	b.until(stopped, "done")
	b.often(stopped, 3)
	next(4)
	b.saysHowOften(b.answerTo(next(5)), 5)
}

func TestTheCountEndsWhereAlertsAreForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-54")
	b := newAlertBench(t)
	ages := []string{"30 days", "30 days 1 microsecond", "29 days", "2 hours"}
	var sent []string
	for range ages {
		sent = append(sent, b.analysed(lagTold))
		b.passes(2 * time.Hour)
	}
	b.Clock.StopAt(time.Now().Truncate(time.Microsecond))
	for i, age := range ages {
		_, err := b.DB.Exec(t.Context(), "update alerts set created_at = $2::timestamptz - $3::interval where source_ts = $1", sent[i], b.Clock.Now(), age)
		b.Must(err)
	}
	last := b.analysed(lagTold)
	b.often(last, 4)
	if n := b.Count("select count(*) from alerts where source_ts = $1", sent[1]); n != 0 {
		t.Error("an alert that does not count is kept")
	}
	if n := b.Count("select count(*) from alerts where source_ts = $1 and since = $2::timestamptz - interval '30 days'", last, b.Clock.Now()); n != 1 {
		t.Error("the count does not begin with the alert that is exactly 30 days old")
	}
}

func TestTheCountOfAnAlertStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-55", "REP-58")
	b := newAlertBench(t)
	for range 2 {
		b.analysed(lagTold)
		b.passes(2 * time.Hour)
	}
	resume := b.model.Pause()
	third := b.app(alerts, "", lagTold)
	b.requests(3)
	repeat := b.app(alerts, "", lagTold)
	b.Posted(repeat, "Same alert as at")
	b.often(repeat, 4)
	b.stop()
	resume()
	b.start(run.Standard)
	b.saysHowOften(b.answerTo(third), 3)

	b.passes(2 * time.Hour)
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	fifth := b.app(alerts, "", lagTold)
	notice := b.Posted(fifth, "Press Try again")
	b.until(fifth, "done")
	b.saysHowOften(notice, 0)
	b.model.SetScript(nil)
	b.passes(2 * time.Hour)
	b.analysed(lagTold)
	b.Press(rig.Colleague, notice, "Try again")
	b.saysHowOften(b.Posted(fifth, "It is read again."), 5)
	if text := b.lastRequest(); !strings.Contains(text, "This alert came 5 times") || strings.Contains(text, "came 6 times") {
		t.Errorf("another try reads:\n%s", text)
	}
	b.often(fifth, 5)
}

func TestTwoEqualAlertsAtOnceAreCountedOneAfterTheOther(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-54", "REP-55")
	b := newAlertBench(t)
	b.analysed(lagTold)
	b.passes(2 * time.Hour)
	decide := b.undecidedOn("Topic")
	two := []string{b.app(alerts, "", lagTold), b.app(alerts, "", lagTold)}
	b.decisions(3)
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
		if _, err := tx.Exec(t.Context(), "lock table conversations in share mode"); err != nil {
			return err
		}
		decide()
		rig.Eventually(t, "both alerts in front of a lock", func() bool {
			return b.Count("select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'") == 2
		})
		return nil
	}))
	b.handled()
	if n := b.Count("select count(distinct times) from alerts where source_ts = any($1) and times in (2, 3)", two); n != 2 {
		t.Errorf("two equal alerts at once got %d different numbers", n)
	}
}

func TestWhatFollowsBelowARecurringAlertHasNoCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-58", "REP-59")
	b := newAlertBench(t)
	for range 2 {
		b.analysed(lagTold)
		b.passes(2 * time.Hour)
	}
	third := b.app(alerts, "", lagTold)
	answer := b.answerTo(third)
	b.saysHowOften(answer, 3)
	b.Mention(rig.Requester, third, "and now? STUB_REPLY it is fine")
	b.saysHowOften(b.Posted(third, "it is fine"), 0)
	b.Say(rig.Requester, third, "really? STUB_REPLY yes, really")
	b.saysHowOften(b.Posted(third, "yes, really"), 0)
	if n := strings.Count(b.lastRequest(), "This alert came 3 times"); n != 1 {
		t.Errorf("the thread holds the count %d times", n)
	}
	b.handled()
	n := len(b.model.Requests())
	for _, r := range b.model.Requests()[3:n] {
		if strings.Contains(r.AllText(), "Came 3 times") {
			t.Error("a later request reads the line")
		}
	}
}

func TestAnAnswerAfterAVoteHasNoCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-58")
	b := newAlertBench(t)
	for range 2 {
		b.analysed(lagTold)
		b.passes(2 * time.Hour)
	}
	third := b.app(alerts, "", lagTold)
	offer := b.offered(rig.Colleague, b.answerTo(third), "incomplete", "")
	if len(offer.Buttons()) == 0 {
		t.Fatal("no other answer is offered")
	}
	b.take(rig.Colleague, offer, offer.Buttons()[0].Text)
	rig.Eventually(t, "the other answer", func() bool { return len(b.Own(third)) == 2 })
	b.saysHowOften(b.Own(third)[1], 0)
}
