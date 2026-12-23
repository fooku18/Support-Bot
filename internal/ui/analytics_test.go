package ui

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/usage"
)

const (
	trials = "C0E2EC0007"
	other  = "C0E2EC0008"
)

type asked struct {
	at      time.Time
	run     int
	channel string
	model   string
	usd     any
}

func (s *site) spent(all ...asked) {
	s.T.Helper()
	for _, a := range all {
		var run any
		purpose, thread := "decide", ""
		if a.run > 0 {
			run, purpose, thread = fmt.Sprintf("00000000-0000-4000-8000-%012d", a.run), "run", fmt.Sprintf("%d.000001", a.run)
		} else if a.run < 0 {
			run, purpose = fmt.Sprintf("00000000-0000-4000-8000-%012d", -a.run), "ask"
		}
		_, err := s.DB.Exec(s.T.Context(), `insert into model_requests (at, purpose, run_id, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, usd)
			values ($1, $2, $3, $4, $5, $6, $7, 'key', 'anthropic', $8, '', 'completed', 200, 1500, 100, 10, 0, 0, 0, $9)`,
			a.at, purpose, run, team, a.channel, thread, rig.Requester, a.model, a.usd)
		s.Must(err)
	}
}

func (s *site) trialChannel() {
	s.T.Helper()
	s.Must(rig.TurnOn(s.T.Context(), s.Settings, trials, "trials"))
	s.Must(s.Settings.MarkTest(s.T.Context(), "test", team, trials, true))
}

func (s *site) voted(answer string, votes ...[2]string) {
	s.T.Helper()
	ctx := s.T.Context()
	s.Must(pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var run string
		if err := tx.QueryRow(ctx, `with c as (insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) returning id)
			insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, model, effort, answer_ts)
			select $3, 'mention', c.id, $1, $2, '1700000000.000001', $4, $3, 'x', 'done', 'answer', 'opus', 'high', $3 from c returning id`, team, rig.Channel, answer, rig.Requester).Scan(&run); err != nil {
			return err
		}
		for i, v := range votes {
			if err := settings.SaveVote(ctx, tx, run, fmt.Sprintf("U0E2E%05d", i), v[0], v[1]); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *site) wrote(ts, text string) {
	s.T.Helper()
	ctx := s.T.Context()
	s.Must(pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		return settings.SaveReport(ctx, tx, settings.Report{TeamID: team, ChannelID: rig.Channel, ThreadTS: "1700000000.000001", SourceTS: ts, UserID: rig.Requester, Text: text})
	}))
}

func december(day, hour int) time.Time { return time.Date(2026, 12, day, hour, 0, 0, 0, time.UTC) }

func inDecember(c *Config) { c.Now = func() time.Time { return december(10, 9) } }

func TestTheAnalyticsPage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-1", "ANA-2", "ANA-5", "ANA-7")
	s := open(t, inDecember)
	s.trialChannel()
	s.spent(
		asked{december(10, 8), 1, rig.Channel, "claude-one", 1.5}, asked{december(9, 8), 2, rig.Channel, "claude-one", 0.25}, asked{december(9, 9), 2, rig.Channel, "claude-one", nil},
		asked{december(1, 0), 3, other, "claude-one", 0.0625}, asked{december(10, 8), 4, trials, "claude-one", 40}, asked{december(3, 23), 5, other, "claude-one", 7},
	)
	b := s.signedIn(worker)
	p := b.open("/")
	has(t, "the menu", p.Body, `<a href="/analytics">`)
	month := b.shown("/analytics")
	has(t, "the last 30 days", month, "Runs 4 Each once", "Threads 4 4 runs in them", "Requesters 1", "Model requests 5 0 did not complete (0.0%)", "Estimated cost $8.81 4 of 5 requests priced", "Output tokens 50",
		"#alerts 2 2 1 2 2026-12-10 $1.75 2 of 3 requests priced $1.50", other+" 2 2 1 2 2026-12-03 $7.06 $3.53")
	lacks(t, "the last 30 days", month, "trials (test) 1", "$40")
	for link, wants := range map[string][]string{
		"Today": {"Runs 1 Each", "Estimated cost $1.50 All requests priced"}, "Last 7 days": {"Runs 2 Each", "$1.75"}, "Last 30 days": {"Runs 4 Each"},
	} {
		to := regexp.MustCompile(`<a href="([^"]*)"[^>]*>` + link + `</a>`).FindStringSubmatch(b.open("/analytics").Body)
		p := b.open(attributes(`href="` + to[1] + `"`)["href"])
		has(t, link, p.text(), wants...)
		if m := regexp.MustCompile(`aria-current="page">([^<]*)</a>`).FindAllStringSubmatch(p.Body, -1); !slices.ContainsFunc(m, func(one []string) bool { return one[1] == link }) {
			t.Errorf("%s is not marked: %v", link, m)
		}
	}
	has(t, "two dates", b.shown("/analytics?from=2026-12-01&to=2026-12-03"), "Runs 2 Each", "$7.06")
	has(t, "with test channels", b.shown("/analytics?tests=1"), "Runs 5 Each", "$48.81", "#trials Test")
	has(t, "a test channel", b.shown("/analytics?channel="+team+"/"+trials), "Runs 1 Each", "$40.00")
	p = b.open("/analytics?from=2026-12-01&to=2026-12-10&channel=" + team + "/" + other + "&tests=1")
	has(t, "the address of a choice", p.Body, `name="from" value="2026-12-01"`, `name="to" value="2026-12-10"`, `<option value="`+team+"/"+other+`" selected>`, `name="tests" value="1" checked`,
		`href="/analytics?channel=`+team+"%2F"+other+`&amp;from=2026-12-01&amp;tab=models&amp;tests=1&amp;to=2026-12-10"`)
	has(t, "a row of the page", b.open("/analytics").Body, `href="/analytics?channel=`+team+"%2F"+rig.Channel+`&amp;from=2026-11-11&amp;to=2026-12-10"`)
	has(t, "a range without a request", b.shown("/analytics?from=2026-01-01&to=2026-01-02"), "Estimated cost — No request used tokens", "No model request in this range.")
	s.spent(asked{december(5, 1), 6, "C0E2EC0009", "claude-one", nil})
	has(t, "a cost that is unknown", b.shown("/analytics?channel="+team+"/C0E2EC0009"), "Estimated cost Unknown 0 of 1 request priced")
}

func TestTheCostTab(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-6", "ANA-8", "ANA-9")
	s := open(t, inDecember)
	s.spent(
		asked{december(10, 1), 1, rig.Channel, "one", 0.5}, asked{december(10, 2), 1, rig.Channel, "two", 4}, asked{december(9, 1), 2, rig.Channel, "three", 2},
		asked{december(9, 2), 3, rig.Channel, "four", 0.25}, asked{december(9, 3), 4, rig.Channel, "five", 1}, asked{december(9, 4), 5, rig.Channel, "five", nil}, asked{december(9, 5), 0, rig.Channel, "four", 0.25},
	)
	b := s.signedIn(worker)
	p := b.open("/analytics?tab=models&from=2026-12-09&to=2026-12-10")
	has(t, "the tab", p.text(), "Estimated cost $8.00 6 of 7 requests priced", "Cost per run $1.50 Median of 4 runs · highest $4.50 · 1 run left out, without a price for every request",
		"two anthropic 1 1 $4.00 100 10 1.5 s 0.0%", "Runs 6 $7.75", "Deciding whether a message was meant for the assistant 1 $0.25",
		"#alerts Open in Slack 2026-12-10 01:00 UTC 1 2 $4.50", "The ledger holds 7 requests since 2026-12-09, the last one of 2026-12-10 02:00 UTC. It keeps 400 days.",
		"Day two three five Other models 2026-12-09 — $2.00 $1.00 $0.50 2026-12-10 $4.00 — — $0.50")
	has(t, "the page", p.Body, `href="https://slack.com/archives/`+rig.Channel+`/p1000001"`, `title="2026-12-10: two $4.00, Other models $0.50"`, `title="2026-12-09: three $2.00, five $1.00, Other models $0.50"`,
		`<rect class="s1" y="33.33%" width="100%" height="66.67%" rx="2"/><rect class="other" y="25.00%" width="100%" height="7.08%" rx="2"/>`, `<i class="other"></i>Other models`)
	if n := strings.Count(p.Body, `<rect class="`); n != 5 {
		t.Errorf("the chart has %d blocks", n)
	}
	first := func(threads int) string {
		var all []asked
		for i := range threads {
			all = append(all, asked{december(1, 1), 100 + i, rig.Channel, "one", float64(i + 1)})
		}
		s.spent(all...)
		return b.shown("/analytics?tab=models&from=2026-12-01&to=2026-12-01")
	}
	has(t, "a day with one model", first(12), "Day one 2026-12-01 $78.00")
	if p := b.open("/analytics?tab=models&from=2026-12-01&to=2026-12-01"); strings.Count(p.Body, "Open in Slack") != 10 || strings.Contains(p.Body, `class="legend"`) || strings.Contains(p.text(), "2026-12-01 01:00 UTC 1 1 $2.00") {
		t.Errorf("the most expensive threads: %s", p.text())
	}
	s.spent(asked{december(2, 1), -200, rig.Channel, "one", 2.0})
	p = b.open("/analytics?tab=models&from=2026-12-02&to=2026-12-02")
	has(t, "a question on the terminal", p.text(), "Questions of an operator (lumi ask) 1 $2.00")
	if strings.Contains(p.Body, "Open in Slack") {
		t.Errorf("a question on the terminal is listed as a thread: %s", p.text())
	}
}

func TestALongRangeHasNoChart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-17")
	s := open(t, inDecember)
	s.spent(asked{december(1, 1), 1, rig.Channel, "one", 0.5})
	b := s.signedIn(worker)
	for _, tab := range []string{"", "&tab=models"} {
		p := b.open("/analytics?from=2026-09-10&to=2026-12-10" + tab)
		has(t, "92 days", p.Body, `class="plot"`, `title="2026-09-10: no r`)
		p = b.open("/analytics?from=2026-09-09&to=2026-12-10" + tab)
		has(t, "93 days", p.text(), "A chart shows at most 92 days. Choose a shorter range to see it.", "$0.50")
		lacks(t, "93 days", p.Body, `class="plot"`)
	}
}

func TestVotesOnThePage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-10")
	s := open(t, inDecember)
	b := s.signedIn(worker)
	has(t, "without votes", b.shown("/analytics"), "No votes yet.")
	s.voted("1700000009.000009", [2]string{"up", ""}, [2]string{"down", "wrong"}, [2]string{"down", "wrong"}, [2]string{"down", "other"})
	p := b.open("/analytics?from=2020-01-01&to=2020-01-02")
	has(t, "the page", p.text(), "#alerts Open in Slack opus high 1 3 Wrong or outdated (2), Other")
	has(t, "the page", p.Body, `href="https://slack.com/archives/`+rig.Channel+`/p1700000009000009?cid=`+rig.Channel+`&amp;thread_ts=1700000000.000001"`)
	for i := range 50 {
		s.voted(fmt.Sprintf("17000001%02d.000001", i), [2]string{"up", ""})
	}
	p = b.open("/analytics")
	if n := strings.Count(p.Body, `/p17000`); n != 50 || strings.Contains(p.text(), "Wrong or outdated") {
		t.Errorf("%d answers are listed", n)
	}
}

func TestWrittenFeedback(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-11")
	s := open(t, inDecember)
	for i := range 51 {
		s.wrote(fmt.Sprintf("1700000100.%06d", i), fmt.Sprintf("report %d.", i))
	}
	s.wrote("1700000200.000001", "It says:\n  <b>nothing</b>")
	b := s.signedIn(worker)
	p := b.open("/analytics")
	has(t, "the newest", p.Body, "<p class=\"said\">It says:\n  &lt;b&gt;nothing&lt;/b&gt;</p>", `href="https://slack.com/archives/`+rig.Channel+`/p1700000000000001"`)
	has(t, "the newest", p.text(), "report 50.", "report 2.", "#alerts · "+rig.Requester+" · Open thread", "Older")
	lacks(t, "the newest", p.text(), "report 1.", "Newer", "Delete")
	if p := b.send(http.MethodPost, "/feedback/2/delete", nil); p.Status != http.StatusForbidden {
		t.Errorf("a member deletes a report: %d", p.Status)
	}
	b = s.signedIn(boss)
	p = b.open("/analytics?from=2026-12-01&to=2026-12-02&reports=50")
	has(t, "the next page", p.text(), "report 1.", "report 0.", "Newer")
	lacks(t, "the next page", p.text(), "report 2.", "Older")
	p = b.submit(p, "Delete")
	if p.Path != "/analytics?from=2026-12-01&reports=50&to=2026-12-02" {
		t.Errorf("after deleting the page is %s", p.Path)
	}
	has(t, "after deleting", p.text(), "Feedback deleted.", "report 0.")
	lacks(t, "after deleting", p.text(), "report 1.")
	if c := s.latest(); c.Action != "feedback.delete" || c.Actor != boss || strings.Contains(string(c.Detail), "report 1") {
		t.Errorf("recorded %+v", c)
	}
	if p := b.send(http.MethodPost, "/feedback/2/delete", nil); p.Status != http.StatusNotFound {
		t.Errorf("deleting it twice: %d", p.Status)
	}
}

func TestTheFirstPageShowsTheLastWeek(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-12")
	s := open(t, inDecember)
	s.trialChannel()
	s.spent(asked{december(10, 1), 1, rig.Channel, "one", 0.5}, asked{december(4, 0), 2, rig.Channel, "one", 0.25}, asked{december(4, 0), 0, rig.Channel, "one", nil},
		asked{december(3, 23), 3, rig.Channel, "one", 8}, asked{december(9, 1), 4, trials, "one", 16})
	p := s.signedIn(worker).open("/")
	has(t, "the first page", p.text(), "Last 7 days Runs 2 In 2 threads Requesters 1 People and bots Model requests 3 0 did not complete Estimated cost $0.75 2 of 3 requests priced", "2026-12-04 to 2026-12-10 (UTC), without test channels")
	has(t, "the first page", p.Body, `href="/analytics?from=2026-12-04&amp;to=2026-12-10"`)
}

func TestCostsForScripts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-13", "UIX-29")
	s := open(t, inDecember)
	s.Must(rig.TurnOn(t.Context(), s.Settings, other, "=cmd()"))
	s.spent(asked{december(10, 1), 1, rig.Channel, "one", 0.5}, asked{december(9, 1), 2, other, "one", 0.25}, asked{december(9, 2), 2, other, "=one,two", nil}, asked{december(9, 3), 0, "", "one", nil})
	key, err := s.Accounts.NewToken(t.Context(), "test", "script")
	s.Must(err)
	bearer := []string{"Authorization", "Bearer " + key}
	header := "label,requests,completed_requests,failed_requests,interrupted_requests,input_tokens,output_tokens,agent_model_estimate_usd,priced_steps,steps"
	session, stranger := s.signedIn(worker), s.visitor()
	for group, want := range map[string]string{
		"":        "day," + header + "\r\n2026-12-10,2026-12-10,1,1,0,0,100,10,0.5,1,1\r\n2026-12-09,2026-12-09,3,3,0,0,300,30,0.25,1,3\r\n",
		"channel": "teamId,channelId," + header + "\r\n" + team + "," + other + ",#=cmd(),2,2,0,0,200,20,0.25,1,2\r\n" + team + ",,unknown channel,1,1,0,0,100,10,,0,1\r\n" + team + "," + rig.Channel + ",#alerts,1,1,0,0,100,10,0.5,1,1\r\n",
		"purpose": "purpose," + header + "\r\nrun,run,3,3,0,0,300,30,0.75,2,3\r\ndecide,decide,1,1,0,0,100,10,,0,1\r\n",
		"model":   "route,model," + header + "\r\nanthropic,one,anthropic/one,3,3,0,0,300,30,0.75,2,3\r\nanthropic,\"'=one,two\",\"anthropic/=one,two\",1,1,0,0,100,10,,0,1\r\n",
		"route":   "route," + header + "\r\nanthropic,anthropic,4,4,0,0,400,40,0.75,2,4\r\n",
	} {
		path := "/costs.csv?from=2026-12-09&to=2026-12-10&group=" + group
		for who, p := range map[string]page_{"a member": session.open(path), "a token": stranger.send(http.MethodGet, path, nil, bearer...)} {
			if p.Status != http.StatusOK || p.Body != want {
				t.Errorf("%s gets by %q %d\n%q\nand not\n%q", who, group, p.Status, p.Body, want)
			}
			if name := `attachment; filename="costs-` + strings.TrimSpace(group+strings.Repeat("day", 1-min(1, len(group)))) + `-2026-12-09-2026-12-10.csv"`; p.Header.Get("Content-Disposition") != name || p.Header.Get("Content-Type") != "text/csv; charset=utf-8" {
				t.Errorf("the headers are %v", p.Header)
			}
		}
		if _, err := csv.NewReader(strings.NewReader(want)).ReadAll(); err != nil {
			t.Error(err)
		}
	}
	if p := session.send(http.MethodGet, "/costs.csv", nil, "Authorization", "Basic cHJveHk6eA=="); p.Status != http.StatusOK {
		t.Errorf("behind a proxy with a password of its own a member gets %d", p.Status)
	}
	for path, status := range map[string]int{"/costs.csv": http.StatusSeeOther, "/api/costs": http.StatusUnauthorized} {
		if p := stranger.send(http.MethodGet, path, nil); p.Status != status {
			t.Errorf("a stranger gets %d of %s", p.Status, path)
		}
	}
	for path, p := range map[string]page_{"/costs.csv": stranger.send(http.MethodGet, "/costs.csv", nil, "Authorization", "Bearer made-up"), "/api/costs": session.send(http.MethodGet, "/api/costs", nil)} {
		if p.Status != http.StatusUnauthorized {
			t.Errorf("%s answers %d", path, p.Status)
		}
	}
	p := stranger.send(http.MethodGet, "/api/costs?from=2026-12-09&to=2026-12-10&group=channel", nil, bearer...)
	want := fmt.Sprintf(`{"generatedAt":%d,"from":"2026-12-09","to":"2026-12-10","group":"channel",`+
		`"totals":{"steps":4,"pricedSteps":2,"stepUsd":0.75,"requests":4,"completedRequests":4,"failedRequests":0,"interruptedRequests":0,"inputTokens":400,"outputTokens":40},"rows":[`+
		`{"key":{"channelId":"%[2]s","teamId":"%[3]s"},"label":"#=cmd()","detail":"E2E · %[3]s/%[2]s","steps":2,"pricedSteps":1,"stepUsd":0.25,"requests":2,"completedRequests":2,"failedRequests":0,"interruptedRequests":0,"inputTokens":200,"outputTokens":20},`+
		`{"key":{"channelId":null,"teamId":"%[3]s"},"label":"unknown channel","detail":"E2E · %[3]s/","steps":1,"pricedSteps":0,"stepUsd":null,"requests":1,"completedRequests":1,"failedRequests":0,"interruptedRequests":0,"inputTokens":100,"outputTokens":10},`+
		`{"key":{"channelId":"%[4]s","teamId":"%[3]s"},"label":"#alerts","detail":"E2E · %[3]s/%[4]s","steps":1,"pricedSteps":1,"stepUsd":0.5,"requests":1,"completedRequests":1,"failedRequests":0,"interruptedRequests":0,"inputTokens":100,"outputTokens":10}],`+
		`"ledger":{"requestRows":4,"lastReceivedAt":%d,"firstDay":"2026-12-09","retentionDays":400}}`, december(10, 9).UnixMilli(), other, team, rig.Channel, december(10, 1).UnixMilli())
	if p.Status != http.StatusOK || p.Body != want {
		t.Errorf("%d\n%s\nand not\n%s", p.Status, p.Body, want)
	}
}

func TestWhatAnalyticsRefuses(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-14")
	s := open(t, inDecember)
	key, err := s.Accounts.NewToken(t.Context(), "test", "script")
	s.Must(err)
	b := s.signedIn(worker)
	const wrongDays = "from and to must be days such as 2026-11-30, and from must not be after to."
	for path, reason := range map[string]string{
		"/analytics?from=2026-02-30": wrongDays, "/analytics?to=yesterday": wrongDays, "/analytics?from=2026-12-02&to=2026-12-01": wrongDays, "/analytics?from=2026-12-11": wrongDays,
		"/analytics?channel=" + rig.Channel: "channel must be the ID of a workspace and of a channel, such as T0123456789/C0123456789.", "/analytics?tab=else": "tab must be models or empty.",
		"/analytics?tests=yes": "tests must be 1 or empty.", "/analytics?reports=-1": "reports must be a number from 0 to 1000000.", "/analytics?reports=x": "reports must be a number from 0 to 1000000.",
		"/costs.csv?group=mode": "group must be one of day, channel, purpose, model, route.", "/costs.csv?to=2026-13-01": wrongDays,
	} {
		p := b.open(path)
		if p.Status != http.StatusBadRequest || !strings.Contains(p.text(), reason) {
			t.Errorf("%s: %d %s", path, p.Status, p.text())
		}
		if query, found := strings.CutPrefix(path, "/costs.csv"); found {
			var body map[string]string
			p := s.visitor().send(http.MethodGet, "/api/costs"+query, url.Values{}, "Authorization", "Bearer "+key)
			if err := json.Unmarshal([]byte(p.Body), &body); err != nil || p.Status != http.StatusBadRequest || body["error"] != reason {
				t.Errorf("the API answers %s with %d %s", query, p.Status, p.Body)
			}
		}
	}
}

func TestNumbersOnPages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ANA-5")
	for amount, want := range map[float64]string{0: "$0.00", 0.5: "$0.50", 0.0625: "$0.0625", 0.0001234: "$0.000123", 0.001: "$0.001", 0.999: "$0.999", 1: "$1.00", 1234567.891: "$1,234,567.89", 12.345: "$12.35", 100: "$100.00"} {
		if got := usd(amount); got != want {
			t.Errorf("%v is shown as %s", amount, got)
		}
	}
	for n, want := range map[int64]string{0: "0", 999: "999", 9999: "9,999", 10_000: "10K", 12_345: "12.3K", 999_949: "999.9K", 999_960: "1M", 1_250_000: "1.2M", 3_000_000_000: "3B"} {
		if got := short(n); got != want {
			t.Errorf("%d is shown as %s", n, got)
		}
	}
	for ms, want := range map[float64]string{0: "0 ms", 999: "999 ms", 1500: "1.5 s", 59_949: "59.9 s", 59_960: "1 min 0 s", 125_400: "2 min 5 s"} {
		if got := duration(ms); got != want {
			t.Errorf("%v ms are shown as %s", ms, got)
		}
	}
	for value, want := range map[float64]float64{0: 2, 2: 2, 3: 4, 5: 6, 7: 8, 9: 10, 10: 10, 11: 20, 41: 60} {
		if got := niceTop(value, 2); got != want {
			t.Errorf("a scale for %v ends at %v", value, got)
		}
	}
	if got := usage.KeptDays; got != 400 {
		t.Errorf("the ledger keeps %d days", got)
	}
}
