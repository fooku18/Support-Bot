package bot_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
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
	lag       = "[P2] [Triggered on {consumer_group:shop-us,partition:3}] Topic not being consumed - orders"
	lagAgain  = "[P2] [Triggered on {consumer_group:shop-us,partition:11}] Topic not being consumed - orders-"
	noPromise = "Mention me here for an analysis."
)

func newAlertBench(t *testing.T) *bench {
	b := newBench(t)
	b.answersNewMessages("")
	b.trust(alerts)
	return b
}

func (b *bench) passes(d time.Duration) {
	b.T.Helper()
	for _, table := range []string{"runs", "alerts"} {
		_, err := b.DB.Exec(context.Background(), "update "+table+" set created_at = created_at - $1::interval", d.String())
		b.Must(err)
	}
	_, err := b.DB.Exec(context.Background(), "update alerts set since = since - $1::interval", d.String())
	b.Must(err)
}

func (b *bench) analysed(text string) string {
	b.T.Helper()
	ts := b.app(alerts, "", text)
	b.until(ts, "done")
	return ts
}

func sameAs(ts string) string {
	seconds, _, _ := strings.Cut(ts, ".")
	n, _ := strconv.ParseInt(seconds, 10, 64)
	return fmt.Sprintf("Same alert as at <!date^%d^{time}|%s UTC>. ", n, time.Unix(n, 0).UTC().Format("15:04"))
}

func thatThread(ts string) string {
	return "<" + fakeslack.Permalink(rig.Channel, ts, "") + "|in that thread>"
}

func analysisOf(ts string) string {
	return sameAs(ts) + "The analysis is " + thatThread(ts) + ". Mention me here for a fresh one."
}

func (b *bench) getsLine(ts, want string) {
	b.T.Helper()
	b.Posted(ts, "Same alert as at")
	b.handled()
	if own := b.Own(ts); len(own) != 1 || own[0].Text != want {
		b.T.Errorf("%d messages below the repeat, the first is\n%s\nwant\n%s", len(own), own[0].Text, want)
	}
	if got := b.startedBy(ts); len(got) != 0 {
		b.T.Errorf("the repeat started %+v", got)
	}
}

func TestARepeatedAlertGetsOneLine(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-30", "REP-35")
	b := newAlertBench(t)
	first := b.analysed("#101: " + lag + "\nSTUB_REPLY **Action needed: orders team.** Look at the consumer.")
	repeat := b.app(alerts, "", "#102: "+lagAgain+"\nsecret details")
	b.getsLine(repeat, analysisOf(first))
	if decisions, requests := len(b.model.Decisions()), len(b.model.Requests()); decisions != 2 || requests != 1 {
		t.Errorf("%d decisions and %d requests for two alerts", decisions, requests)
	}
	want := fmt.Sprintf(`msg="automatic reply skipped" reason=repeated_alert channel=%s message_ts=%s thread_ts=%s`, rig.Channel, repeat, repeat)
	if strings.Count(b.Logged(), want) != 1 || strings.Contains(b.Logged(), "secret") {
		t.Errorf("the log does not say once, or says too much: %s", want)
	}
	b.passes(59 * time.Minute)
	b.getsLine(b.app(alerts, "", lag), analysisOf(first))
	b.passes(2 * time.Minute)
	later := b.analysed(lag)
	b.getsLine(b.app(alerts, "", lag), analysisOf(later))
	b.toldNothing()
	b.Mention(rig.Requester, repeat, "and now? STUB_REPLY it is fine again")
	b.Posted(repeat, "it is fine again")
	requests := b.model.Requests()
	if text := requests[len(requests)-1].AllText(); !strings.Contains(text, "Topic not being consumed") {
		t.Errorf("a mention below a repeat does not read the alert: %s", text)
	}
}

func TestTheLineOfARepeatSurvivesARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-35")
	b := newAlertBench(t)
	first := b.analysed(lag)
	var posts atomic.Int32
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.HasPrefix(p.Get("text"), "Same alert") && posts.Add(1) == 1 {
			return &fakeslack.Fault{Status: 503, AfterEffect: true}
		}
		return nil
	})
	repeat := b.app(alerts, "", lag)
	rig.Eventually(t, "the post whose answer is lost", func() bool { return posts.Load() > 0 })
	b.stop()
	b.start(run.Standard)
	b.getsLine(repeat, analysisOf(first))
	b.Slack.Redeliver()
	b.never("the line stands there twice", func() bool { return len(b.Own(repeat)) != 1 })
}

func TestWhichAlertsAreTheSame(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-36", "REP-37", "REP-43", "REP-60")
	b := newAlertBench(t)
	const id = "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b"
	for name, c := range map[string]struct {
		one, two string
		same     bool
	}{
		"the same title":                 {lag, lag, true},
		"another body":                   {lag + "\n5 messages", lag + "\n9 messages", true},
		"another number of the alert":    {"#1: " + lag, "#22: " + lag, true},
		"another partition":              {lag, strings.Replace(lag, "partition:3", "partition:14", 1), true},
		"cut at the end":                 {lag, lag + "...", true},
		"other spaces":                   {lag, strings.ReplaceAll(lag, " ", "  "), true},
		"another link around it":         {"<https://alerts.example.com/a/1|#1: " + lag + ">", "<https://alerts.example.com/a/2|#2: " + lag + ">", true},
		"another link behind it":         {lag + " https://alerts.example.com/a/1", lag + " https://alerts.example.com/a/2", true},
		"another UUID":                   {lag + " " + id, lag + " " + strings.ReplaceAll(id, "3", "4"), true},
		"a state without a priority":     {"[Warn on {host:a}] Disk is full", "[Warn on {host:a}] Disk is full", true},
		"without data":                   {"[No data] Disk is full", "[No data] Disk is full", true},
		"another priority":               {lag, strings.Replace(lag, "[P2]", "[P1]", 1), false},
		"another group":                  {lag, strings.Replace(lag, "shop-us", "shop-ca", 1), false},
		"another service with a number":  {"[P2] api-1 is down", "[P2] api-2 is down", false},
		"another number in the title":    {"[P2] Queue 7 is full", "[P2] Queue 8 is full", false},
		"only a priority":                {"[P2]", "[P2]", false},
		"one word beside the brackets":   {"[P2] [Triggered on {host:a b}] Down", "[P2] [Triggered on {host:a b}] Down", false},
		"cut inside of the brackets":     {"[P2] [Triggered on {consumer_group:shop us", "[P2] [Triggered on {consumer_group:shop us", false},
		"no priority and no state":       {"Checkout is down", "Checkout is down", false},
		"a line above the title":         {"New alert\n#1: " + lag, "New alert\n\n#2: " + lagAgain, true},
		"another line above the title":   {"Checkout is down\n" + lag, "Search is down\n" + lag, false},
		"a line above only one of them":  {lag, "New alert\n" + lag, false},
		"another group below a line":     {"New alert\n" + lag, "New alert\n" + strings.Replace(lag, "shop-us", "shop-ca", 1), false},
		"another line below the title":   {lag + "\n[P1] of the shop", lag + "\n[P3] of the shop", true},
		"a priority in the third line":   {"New alert\nCheckout is down\n" + lag, "New alert\nCheckout is down\n" + lag, false},
		"two requests of an app":         {"Review 123", "Review 124", false},
		"a priority that does not exist": {"[P7] Disk is full", "[P7] Disk is full", false},
		"a state at the beginning":       {"Triggered: prod | shop.app | Queue is slow", "Triggered: prod | shop.app | Queue is slow", true},
		"triggered again":                {"Re-Triggered: prod | Queue is slow", "Re-Triggered: prod | Queue is slow", true},
		"a warning at the beginning":     {"Warn: prod | Start page | p75 is near its target", "Warn: prod | Start page | p75 is near its target", true},
		"no data at the beginning":       {"No data: Disk is full", "No data: Disk is full", true},
		"no data in capitals":            {"No Data: Disk is full", "No Data: Disk is full", true},
		"a bold state":                   {"*Warn: Disk is full*", "*Warn: Disk is full*", true},
		"a state below a line":           {"New alert\nWarn: Disk is full", "New alert\nWarn: Disk is full", true},
		"a state around a link":          {"<https://alerts.example.com/a/1|Warn: prod | Disk is full>", "<https://alerts.example.com/a/2|Warn: prod | Disk is full>", true},
		"another state":                  {"Triggered: prod | Disk is full", "Warn: prod | Disk is full", false},
		"another part behind a bar":      {"Warn: prod | shop.app | Queue is slow", "Warn: prod | mail.app | Queue is slow", false},
		"the end of an alert":            {"Recovered: prod | Disk is full", "Recovered: prod | Disk is full", false},
		"a state within the line":        {"The state is Warn: Disk is full", "The state is Warn: Disk is full", false},
		"a state without a colon":        {"Triggered by a new disk", "Triggered by a new disk", false},
		"a longer word than the state":   {"Warning: Disk is full", "Warning: Disk is full", false},
		"one word behind the state":      {"Triggered: prod | 7", "Triggered: prod | 7", false},
	} {
		first := b.app(alerts, "", c.one)
		b.handled()
		second := b.app(alerts, "", c.two)
		b.handled()
		if len(b.startedBy(first)) != 1 || (len(b.startedBy(second)) == 0) != c.same {
			t.Errorf("%s: %d and %d runs, the same alert: %v", name, len(b.startedBy(first)), len(b.startedBy(second)), c.same)
		}
		b.passes(61 * time.Minute)
	}
}

func TestAnAlertInAnAttachment(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-35", "REP-36", "REP-43")
	for name, pretext := range map[string]string{"with a line above the title": "New alert", "with the title first": ""} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newAlertBench(t)
			n := 0
			send := func(group string) string {
				n++
				attachment, err := json.Marshal([]map[string]any{{
					"fallback": "New alert", "pretext": pretext, "color": "danger",
					"title":      fmt.Sprintf("#%d: [P4] [Triggered on {consumer_group:%s,partition:%d}] Topic not being consumed - orders", 100+n, group, 18+n),
					"title_link": fmt.Sprintf("https://alerts.example.com/alert/detail/%08d-5a4d-4e6f-9b7a-0c1d2e3f4a5b/details", n),
					"text":       fmt.Sprintf("%d messages wait", 1000*n),
					"fields":     []map[string]any{{"title": "Priority", "value": "P4", "short": true}, {"title": "Source", "value": "<https://monitor.example.com|Monitor>", "short": true}},
					"footer":     "Alerting",
				}})
				b.Must(err)
				return b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Alerts", Channel: rig.Channel, Attachments: attachment})
			}
			first := send("shop-us")
			b.until(first, "done")
			b.getsLine(send("shop-us"), analysisOf(first))
			b.until(send("shop-ca"), "done")
		})
	}
}

func TestAnAlertWithItsStateAtTheBeginning(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-35", "REP-36", "REP-53", "REP-60")
	b := newAlertBench(t)
	n := 0
	send := func(title string) string {
		n++
		attachment, err := json.Marshal([]map[string]any{{
			"fallback": title, "color": "danger", "title": title,
			"title_link": fmt.Sprintf("https://monitor.example.com/monitors/42?group=total&from_ts=%d&to_ts=%d&event_id=%d&link_source=slack", 1700000000000+n, 1700000900000+n, 8000000+n),
			"text":       fmt.Sprintf("%d messages wait\nSTUB_REPLY **No action needed.** It is over.\nSTUB_REPLY %s", 1000*n, proposal),
		}})
		b.Must(err)
		return b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Monitor", Channel: rig.Channel, Attachments: attachment})
	}
	const shop, mails = "Triggered: prod | shop.backend.app | Queue is read too slowly", "Triggered: prod | mails.backend.app | Queue is read too slowly"
	first := send(shop)
	b.saysHowOften(b.answerTo(first), 0)
	b.getsLine(send(shop), analysisOf(first))
	b.saysHowOften(b.answerTo(send(mails)), 0)
	b.passes(61 * time.Minute)
	b.saysHowOften(b.answerTo(send(shop)), 3)
	for range 2 {
		recovered := send("Recovered: prod | shop.backend.app | Queue is read too slowly")
		b.saysHowOften(b.answerTo(recovered), 0)
		if b.Count("select count(*) from alerts where source_ts = $1", recovered) != 0 {
			t.Error("the end of an alert has a key")
		}
	}
}

func TestAnAlertThatAnotherTryAnsweredIsRepeated(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-38", "REP-61")
	b := newAlertBench(t)
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	first := b.app(alerts, "", lagTold)
	notice := b.Posted(first, "Press Try again")
	b.until(first, "done")
	b.model.SetScript(nil)
	b.passes(50 * time.Minute)
	resume := b.model.Pause()
	b.Press(rig.Colleague, notice, "Try again")
	b.until(first, "working")
	b.getsLine(b.app(alerts, "", lagTold), sameAs(first)+"I’m looking into it "+thatThread(first)+".")
	resume()
	b.Posted(first, "It is read again.")
	rig.Eventually(t, "the end of the other try", func() bool {
		return b.Count("select count(*) from runs where source_ts = $1 and outcome = 'answer' and state = 'done'", first) == 1
	})
	b.getsLine(b.app(alerts, "", lagTold), analysisOf(first))
	b.passes(59 * time.Minute)
	b.getsLine(b.app(alerts, "", lagTold), analysisOf(first))
	b.passes(2 * time.Minute)
	b.analysed(lagTold)
}

func TestOtherSendersAndChannelsHaveTheirOwnAlerts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-36")
	const other, elsewhere = "B0E2EALERT2", "C0E2EC0077"
	b := newAlertBench(t)
	b.trust(alerts, other)
	b.analysed(lag)
	b.analysed(lag + " again")
	b.until(b.app(other, "", lag), "done")
	b.Slack.AddChannel(fakeslack.Channel{ID: elsewhere, Name: "elsewhere", Members: []string{fakeslack.BotUser, rig.Requester}})
	b.Must(rig.TurnOn(t.Context(), b.Settings, elsewhere, "elsewhere"))
	_, err := b.DB.Exec(t.Context(), "update channels set new_threads = true where channel_id = $1", elsewhere)
	b.Must(err)
	_, err = b.DB.Exec(t.Context(), "update trusted_bots set channels = channels || $1::text where bot_id = $2", elsewhere, alerts)
	b.Must(err)
	b.until(b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Alerts", Channel: elsewhere, Text: lag}), "done")
}

func TestOnlyAnAlertWithItsAnalysisIsRepeated(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-38")
	b := newAlertBench(t)
	for _, outcome := range []string{"failed", "stopped", "canceled", "withheld", "replaced", "answer"} {
		first := b.analysed(lag)
		_, err := b.DB.Exec(t.Context(), "update runs set outcome = $2 where source_ts = $1", first, outcome)
		b.Must(err)
		second := b.app(alerts, "", lag)
		b.handled()
		if n := len(b.startedBy(second)); (n == 1) != (outcome != "answer") {
			t.Errorf("after a run with the outcome %s the next alert started %d", outcome, n)
		}
		b.passes(61 * time.Minute)
	}
	stopped := b.app(alerts, "", lag+"\nSTUB_HOLD 60")
	b.until(stopped, "working")
	b.Mention(rig.Requester, stopped, "stop")
	b.until(stopped, "done")
	gone := b.analysed(lag)
	b.Slack.Delete(rig.Channel, gone)
	b.handled()
	b.analysed(lag)
}

func TestTwoEqualAlertsAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-39")
	b := newAlertBench(t)
	decide := b.undecidedOn("Topic")
	two := []string{b.app(alerts, "", lag), b.app(alerts, "", lag)}
	b.decisions(2)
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
	if n := len(b.startedBy(two[0])) + len(b.startedBy(two[1])); n != 1 {
		t.Errorf("two equal alerts at once started %d runs", n)
	}
	repeat := two[0]
	if len(b.startedBy(repeat)) > 0 {
		repeat = two[1]
	}
	b.Posted(repeat, "Same alert as at ")
	b.handled()
	lines := 0
	for _, own := range b.Own(repeat) {
		if strings.HasPrefix(own.Text, "Same alert as at ") {
			lines++
		}
	}
	if lines != 1 {
		t.Errorf("the repeat got %d lines", lines)
	}
}

func TestARepeatGetsItsLineAtTheLimitOfRuns(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-27", "REP-44")
	b := newAlertBench(t)
	first := b.analysed(lag)
	b.earlierRuns(29, run.Alert, alerts, "1.000001", 0)
	b.getsLine(b.app(alerts, "", lagAgain), analysisOf(first))
	b.earlierRuns(70, run.BotMention, alerts, "1.000001", 0)
	b.getsLine(b.app(alerts, "", lag), analysisOf(first))
	decisions := len(b.model.Decisions())
	if decisions != 3 {
		t.Errorf("%d decisions for an alert and two repeats", decisions)
	}
	b.startsNothing(b.app(alerts, "", "[P1] Another thing happens"), "an alert too many")
	b.startsNothing(b.app(alerts, "", "Checkout is down"), "a message of an app too many")
	if n := len(b.model.Decisions()); n != decisions {
		t.Errorf("a model was asked %d times about alerts that start nothing anyway", n-decisions)
	}
	decide := b.undecidedOn("Topic")
	repeat := b.app(alerts, "", lag)
	b.decisions(decisions + 1)
	b.Slack.Delete(rig.Channel, first)
	rig.Eventually(t, "the deletion of the first alert", func() bool {
		return b.Count("select count(*) from alerts where source_ts = $1", first) == 0
	})
	decide()
	b.startsNothing(repeat, "a repeat whose first alert is gone")
}

func TestTheLineOfARepeatSaysWhatHolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-40")
	t.Run("while the first run works", func(t *testing.T) {
		b := newAlertBench(t)
		resume := b.model.Pause()
		first := b.app(alerts, "", lag)
		b.until(first, "working")
		b.getsLine(b.app(alerts, "", lag), sameAs(first)+"I’m looking into it "+thatThread(first)+".")
		b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method == "chat.getPermalink" {
				return &fakeslack.Fault{Error: "message_not_found"}
			}
			return nil
		})
		b.getsLine(b.app(alerts, "", lag), sameAs(first)+"I’m looking into it in that thread.")
		resume()
		b.until(first, "done")
		b.getsLine(b.app(alerts, "", lag), sameAs(first)+"The analysis is in that thread. Mention me here for a fresh one.")
	})
	t.Run("the first run ends while Slack looks for the link", func(t *testing.T) {
		t.Parallel()
		b := newAlertBench(t)
		b.model.Pause()
		first := b.app(alerts, "", lag)
		b.until(first, "working")
		var asked atomic.Int32
		ended := make(chan struct{})
		b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method == "chat.getPermalink" {
				asked.Add(1)
				return &fakeslack.Fault{Hold: ended}
			}
			return nil
		})
		repeat := b.app(alerts, "", lag)
		rig.Eventually(t, "the search for the link", func() bool { return asked.Load() > 0 })
		b.Mention(rig.Requester, first, "stop")
		b.until(first, "done")
		close(ended)
		b.getsLine(repeat, sameAs(first)+noPromise)
	})
	for name, ends := range map[string]func(b *bench, first string){
		"the first run ends without an answer": func(b *bench, first string) { b.Mention(rig.Requester, first, "stop") },
		"the first alert is deleted":           func(b *bench, first string) { b.Slack.Delete(rig.Channel, first) },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newAlertBench(t)
			b.model.Pause()
			first := b.app(alerts, "", lag)
			b.until(first, "working")
			var tries atomic.Int32
			var ended atomic.Bool
			b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if method == "chat.postMessage" && strings.HasPrefix(p.Get("text"), "Same alert") && !ended.Load() {
					tries.Add(1)
					return &fakeslack.Fault{RetryAfter: 1}
				}
				return nil
			})
			repeat := b.app(alerts, "", lag)
			rig.Eventually(t, "a try to post the line", func() bool { return tries.Load() > 0 })
			ends(b, first)
			b.until(first, "done")
			rig.Eventually(t, "the handling of what ended the run", func() bool {
				return b.Slack.Unacknowledged() == 0 && b.Count("select count(*) from slack_events where handled_at is null and lane not like 'replies:%'") == 0
			})
			ended.Store(true)
			b.getsLine(repeat, sameAs(first)+noPromise)
		})
	}
}

func TestADeletedAlertIsForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-41")
	b := newAlertBench(t)
	first := b.analysed(lag)
	repeat := b.app(alerts, "", lag)
	b.getsLine(repeat, analysisOf(first))
	if n := b.Count("select count(*) from alerts"); n != 2 {
		t.Fatalf("%d alerts are known, want 2", n)
	}
	if n := b.Count("select count(*) from alerts a where a::text like '%Topic%' or convert_from(key, 'latin1') like '%Topic%'"); n != 0 {
		t.Error("the title of an alert is stored")
	}
	for left, ts := range []string{first, repeat} {
		b.Slack.Delete(rig.Channel, ts)
		b.handled()
		if n := b.Count("select count(*) from alerts where source_ts = $1", ts); n != 0 {
			t.Errorf("a deleted alert is still known")
		}
		if n := b.Count("select count(*) from alerts"); n != 1-left {
			t.Errorf("%d alerts are left, want %d", n, 1-left)
		}
	}
}

func TestOldAlertsAreForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-42")
	b := newAlertBench(t)
	old := b.analysed(lag)
	b.passes(2 * 24 * time.Hour)
	recent := b.analysed(lag)
	b.passes(29 * 24 * time.Hour)
	b.analysed("[P1] Another thing happens")
	for ts, want := range map[string]int{old: 0, recent: 1} {
		if n := b.Count("select count(*) from alerts where source_ts = $1", ts); n != want {
			t.Errorf("%d rows of an alert, want %d", n, want)
		}
	}
}

const floodOfAlerts = `
0 us 0 orders
1 ca 4 orders
2 us 1 orders-
4 jp 2 orders
5 [P3] [Warn on {service:checkout}] Error rate is high
7 br 0 orders-
8 us 7 orders
10 in 3 orders
12 ca 5 orders-
14 au 1 orders
16 us 2 orders
17 jp 6 orders-
19 nz 0 orders
21 br 9 orders
23 mx 4 orders
25 in 11 orders-
27 us 3 orders
29 ca 0 orders
33 jp 2 orders
35 nz 5 orders-
38 br 1 orders
40 mx 10 orders-
42 us 6 orders
45 in 7 orders
48 [P2] [Triggered] Queue is growing - mails
50 ca 3 orders
54 au 2 orders
58 us 4 orders-
81 [P1] [No data on {host:db-1}] Disk usage is unknown
`

func TestAFloodOfAlerts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-27", "REP-35", "REP-36")
	group := regexp.MustCompile(`\{[^{}]*\}`)
	for name, c := range map[string]struct {
		title func(string) string
		runs  int
	}{
		"as they came":                   {func(title string) string { return title }, 11},
		"as if the group did not matter": {func(title string) string { return group.ReplaceAllString(title, "") }, 4},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newAlertBench(t)
			var sent []string
			before := 0
			for line := range strings.Lines(strings.TrimSpace(floodOfAlerts)) {
				when, title, _ := strings.Cut(strings.TrimSpace(line), " ")
				minute, err := strconv.Atoi(when)
				b.Must(err)
				if f := strings.Fields(title); len(f) == 3 {
					title = fmt.Sprintf("[P2] [Triggered on {consumer_group:shop-%s,partition:%s}] Topic not being consumed - %s", f[0], f[1], f[2])
				}
				b.passes(time.Duration(minute-before) * time.Minute)
				before = minute
				sent = append(sent, b.app(alerts, "", fmt.Sprintf("#%d: %s", 1000+len(sent), c.title(title))))
				b.handled()
			}
			runs, lines := 0, 0
			for _, ts := range sent {
				if n := len(b.startedBy(ts)); n > 0 {
					runs += n
				} else if own := b.Own(ts); len(own) == 1 && strings.HasPrefix(own[0].Text, "Same alert as at ") {
					lines++
				}
			}
			if len(sent) != 29 || runs != c.runs || lines != len(sent)-c.runs {
				t.Errorf("%d alerts got %d analyses and %d lines, want %d analyses", len(sent), runs, lines, c.runs)
			}
		})
	}
}
