package request_test

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/spec"
)

const another = "C0E2EC0077"

func (b *bench) alerted(channel, key string, ago time.Duration, times int) (ts string) {
	b.T.Helper()
	ts = b.Slack.Send(fakeslack.Draft{BotID: "B0E2EALERT", Channel: channel, Text: "SECRET of an alert"})
	_, err := b.DB.Exec(context.Background(), "insert into alerts (team_id, channel_id, source_ts, key, event_key, created_at, times, since) values ($1, $2, $3, $4, $3, now() - $5::interval, $6, '2026-01-02 03:04Z')",
		fakeslack.TeamID, channel, ts, []byte(key), ago.String(), times)
	b.Must(err)
	return ts
}

func (b *bench) analysed(channel, key string, ago time.Duration, outcome string) (link, answer string) {
	b.T.Helper()
	ts := b.alerted(channel, key, ago, 1)
	answer = b.Slack.Send(fakeslack.Draft{BotID: "B0E2EALERT", Channel: channel, Thread: ts, Text: "SECRET of an answer"})
	posted := answer
	if outcome == "not posted" {
		outcome, posted = "answer", ""
	}
	_, err := b.DB.Exec(context.Background(), `with t as (insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) returning id)
		insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, answer_ts) select $3, 'alert', id, $1, $2, $3, 'B0E2EALERT', $3, 'SECRET', 'done', $4, $5 from t`,
		fakeslack.TeamID, channel, ts, outcome, posted)
	b.Must(err)
	return "<" + fakeslack.Permalink(channel, answer, ts) + ">", answer
}

func (b *bench) nextAlert(times int) string {
	b.T.Helper()
	ts := b.alerted(rig.Channel, "key", 0, times)
	seen := b.served(ts, func(tx pgx.Tx) (conversation string, err error) {
		s := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: ts, User: rig.Requester, Source: ts}
		conversation, _, err = run.Accept(context.Background(), tx, run.Start{Subject: s, EventKey: ts, Kind: run.Alert, Text: "the queue is not read"})
		return conversation, err
	})
	_, err := b.DB.Exec(context.Background(), "delete from alerts where source_ts = $1", ts)
	b.Must(err)
	text := seen.text()
	if strings.Contains(text, "SECRET") {
		b.T.Errorf("the request holds text of another thread:\n%s", text)
	}
	_, told, _ := strings.Cut(text, "\nThis alert came ")
	told, _, _ = strings.Cut(told, "\n\nthe queue is not read")
	return told
}

func TestARecurringAlertBringsLinksToItsEarlierAnswers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-56", "REP-62", "RUN-4")
	b := newBench(t)
	b.says = "**No action needed.** It is over.\n**Proposal: accept it.** It is rare."
	b.Slack.AddChannel(fakeslack.Channel{ID: another, Name: "another", Members: []string{fakeslack.BotUser}})
	b.Must(rig.TurnOn(t.Context(), b.Settings, another, "another"))
	const came = "7 times in this channel since 2026-01-02 03:04 UTC."
	b.analysed(another, "key", time.Hour, "answer")
	b.analysed(rig.Channel, "other", time.Hour, "answer")
	b.analysed(rig.Channel, "key", time.Hour, "failed")
	b.analysed(rig.Channel, "key", time.Hour, "not posted")
	b.alerted(rig.Channel, "key", time.Hour, 1)
	check(t, "without an earlier answer", b.nextAlert(7), came)
	fifth, _ := b.analysed(rig.Channel, "key", 50*time.Hour, "answer")
	check(t, "with one answer", b.nextAlert(7), came+" Earlier analyses: "+fifth+". Leads to test, not findings to repeat.")
	fourth, _ := b.analysed(rig.Channel, "key", 40*time.Hour, "answer")
	third, gone := b.analysed(rig.Channel, "key", 30*time.Hour, "answer")
	second, _ := b.analysed(rig.Channel, "key", 20*time.Hour, "answer")
	check(t, "with four answers", b.nextAlert(7), came+" Earlier analyses: "+second+", "+third+", "+fourth+". Leads to test, not findings to repeat.")
	sixth, _ := b.analysed(rig.Channel, "key", 60*time.Hour, "answer")
	check(t, "with a late answer to the oldest alert", b.nextAlert(7), came+" Earlier analyses: "+sixth+", "+second+", "+third+". Leads to test, not findings to repeat.")
	b.Slack.Delete(rig.Channel, gone)
	check(t, "without a deleted answer", b.nextAlert(7), came+" Earlier analyses: "+sixth+", "+second+". Leads to test, not findings to repeat.")
	check(t, "less often", b.nextAlert(2), "")
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.getPermalink" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	check(t, "without links from Slack", b.nextAlert(7), came)
	b.Slack.SetFault(nil)
	_, err := b.DB.Exec(t.Context(), "delete from conversations")
	b.Must(err)
	check(t, "when the earlier runs are gone", b.nextAlert(7), came)
}
