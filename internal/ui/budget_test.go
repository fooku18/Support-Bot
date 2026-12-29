package ui

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func (s *site) budgetOf(channel string) string {
	s.T.Helper()
	b, err := s.Settings.Budget(s.T.Context(), team, channel)
	s.Must(err)
	return b.USD
}

func (s *site) spentNow(channel string, usd any) {
	s.T.Helper()
	s.spent(asked{time.Now(), 1, channel, "one", usd})
}

func (s *site) limit(channel, usd string) {
	s.T.Helper()
	_, err := s.Settings.SetBudget(s.T.Context(), "test", team, channel, usd, nil)
	s.Must(err)
}

func TestTheBudgetOnThePages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-1", "BUD-2", "BUD-3", "BUD-13")
	s := open(t)
	s.spentNow(rig.Channel, 12.5)
	s.spentNow(other, nil)
	month, next := time.Now().UTC().Format("2006-01"), time.Now().UTC().AddDate(0, 0, 1-time.Now().UTC().Day()).AddDate(0, 1, 0).Format("2006-01-02")
	b, reader := s.signedIn(boss), s.signedIn(worker)
	for path, c := range map[string]struct{ channel, of, action string }{base + "/defaults": {"", "the workspace, all its channels together,", "workspace.budget"}, alerts + "/settings": {rig.Channel, "this channel", "channel.budget"}} {
		has(t, path, b.shown(path), "all model requests of "+c.of+" in a calendar month (UTC)", "$12.50 spent in "+month+", no budget", "A new month starts on "+next+" at $0.")
		p := b.submit(b.open(path), "Save budget", "monthlyUsd", "$1000000")
		if p.Path != path || s.budgetOf(c.channel) != "1000000.00" {
			t.Errorf("%s leads to %s and stores %s", path, p.Path, s.budgetOf(c.channel))
		}
		has(t, path, p.text(), "Monthly budget set to $1,000,000.00.", "$12.50 of $1,000,000.00 spent in "+month)
		if now := s.latest(); now.Actor != boss || now.Action != c.action || string(now.Detail) != `{"to": "1000000.00", "from": ""}` {
			t.Errorf("recorded %+v %s", now, now.Detail)
		}
		p = b.submit(p, "Save budget", "monthlyUsd", "12.5")
		has(t, path, p.text(), "$12.50 of $12.50 spent in "+month+" Used up")
		has(t, path, b.submit(p, "Save budget").text(), "Nothing was changed.")
		read := reader.open(path)
		has(t, path, read.text(), "$12.50 of $12.50 spent in "+month+" Used up", "Only administrators can change the budget.")
		lacks(t, path, read.Body, "monthlyUsd")
		if p := reader.send(http.MethodPost, strings.TrimSuffix(strings.TrimSuffix(path, "/defaults"), "/settings")+"/budget", url.Values{"monthlyUsd": {"5"}, "seen": {"12.50"}}); p.Status != http.StatusForbidden || s.budgetOf(c.channel) != "12.50" {
			t.Errorf("a member changes %s: %d", path, p.Status)
		}
		action, form, err := p.form("Save budget")
		s.Must(err)
		form.Set("monthlyUsd", "")
		has(t, path, b.follow(b.send(http.MethodPost, action, form)).text(), "Monthly budget removed.", "no budget")
		if s.budgetOf(c.channel) != "" {
			t.Errorf("%s keeps %s", path, s.budgetOf(c.channel))
		}
	}
	has(t, "the workspace", b.shown(base+"/defaults"), "1 of 2 requests priced; the others add nothing.")
	lacks(t, "the channel", b.shown(alerts+"/settings"), "requests priced")
}

func TestABudgetThatIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-3", "BUD-12", "UIX-34")
	s := open(t)
	s.limit(rig.Channel, "50")
	b := s.signedIn(boss)
	stale := b.open(alerts + "/settings")
	for _, typed := range []string{"12.345", "1,000", "-1", "1000000.01", "ten"} {
		p := b.submit(stale, "Save budget", "monthlyUsd", typed)
		_, shown, err := p.form("Save budget")
		s.Must(err)
		if p.Status != http.StatusBadRequest || shown.Get("monthlyUsd") != typed || s.budgetOf(rig.Channel) != "50.00" {
			t.Errorf("%s: %d, the form keeps %q", typed, p.Status, shown.Get("monthlyUsd"))
		}
		has(t, typed, p.text(), "The budget must be an amount in US dollars such as 50 or 49.99, at most 1000000.")
	}
	for _, form := range []url.Values{{}, {"seen": {"50.00"}}, {"monthlyUsd": {""}}} {
		if p := b.send(http.MethodPost, alerts+"/budget", form); p.Status != http.StatusBadRequest || s.budgetOf(rig.Channel) != "50.00" {
			t.Errorf("%v: %d", form, p.Status)
		}
	}
	s.limit(rig.Channel, "70")
	p := b.submit(stale, "Save budget", "monthlyUsd", "60")
	_, shown, err := p.form("Save budget")
	s.Must(err)
	if p.Status != http.StatusConflict || shown.Get("monthlyUsd") != "60" || shown.Get("seen") != "70.00" || s.budgetOf(rig.Channel) != "70.00" {
		t.Errorf("an overtaken save: %d %v", p.Status, shown)
	}
	has(t, "an overtaken save", p.text(), "The budget changed in the meantime. Look at it again before you save.", "of $70.00 spent")
	if b.submit(p, "Save budget"); s.budgetOf(rig.Channel) != "60.00" {
		t.Errorf("saved again it is %s", s.budgetOf(rig.Channel))
	}
}

func TestWhereBudgetsAreListed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-6")
	s := open(t)
	b := s.signedIn(worker)
	lacks(t, "Analytics without a budget", b.shown("/analytics"), "This month's budgets")
	s.spentNow(rig.Channel, 12.5)
	s.spentNow(other, nil)
	s.limit("", "50")
	s.limit(rig.Channel, "10")
	month := time.Now().UTC().Format("2006-01")
	p := b.open("/analytics?from=2026-01-01&to=2026-01-02")
	has(t, "Analytics", p.text(), "This month's budgets Workspace E2E $12.50 of $50.00 spent in "+month+" · 1 of 2 requests priced 25%", "#alerts Used up $12.50 of $10.00 spent in "+month+" 125%")
	has(t, "Analytics", p.Body, `<rect width="25" height="6"/>`, `<rect width="100" height="6"/>`, `href="`+alerts+`/settings#budget"`, `href="`+base+`/defaults#budget"`)
	if strings.Index(p.Body, "This month&#39;s budgets") > strings.Index(p.Body, "<dl") {
		t.Error("the budgets are not at the start")
	}
	first := b.open("/")
	has(t, "the first page", first.text(), "#alerts has used its monthly budget $12.50 of $10.00 spent in "+month+" · the assistant starts nothing new there until ")
	lacks(t, "the first page", first.text(), "Workspace E2E has used")
	s.limit("", "0")
	has(t, "the first page", b.shown("/"), "Workspace E2E has used its monthly budget $12.50 of $0.00 spent")
	has(t, "Analytics", b.shown("/analytics"), "Workspace E2E Used up $12.50 of $0.00 spent in "+month+" · 1 of 2 requests priced 100%")
}

func TestBudgetsForScripts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-5", "BUD-12")
	s := open(t)
	s.spentNow(rig.Channel, 12.5)
	s.spentNow(rig.Channel, nil)
	c := s.script()
	now := time.Now().UTC()
	rest := `"month":"` + now.Format("2006-01") + `","resetsAt":"` + now.AddDate(0, 0, 1-now.Day()).AddDate(0, 1, 0).Format("2006-01-02") + `T00:00:00Z","spentUsd":12.5,"steps":2,"pricedSteps":1,"exhausted":`
	for path, channel := range map[string]string{"/api/installations/" + team + "/budget": "", "/api/installations/" + team + "/channels/" + rig.Channel + "/budget": rig.Channel} {
		for _, one := range []struct{ method, body, want string }{
			{"GET", "", `{"monthlyUsd":null,` + rest + `false}`},
			{"PUT", `{"monthlyUsd": "50"}`, `{"monthlyUsd":"50.00",` + rest + `false}`},
			{"GET", "", `{"monthlyUsd":"50.00",` + rest + `false}`},
			{"PUT", `{"monthlyUsd": "12.50"}`, `{"monthlyUsd":"12.50",` + rest + `true}`},
		} {
			same(t, one.method+" "+path+" "+one.body, c.must(one.method, path, one.body), one.want)
		}
		if last := s.latest(); last.Actor != "token:nightly" {
			t.Errorf("recorded %+v", last)
		}
		for _, wrong := range []string{`{}`, `{"monthlyUsd": 50}`, `{"monthlyUsd": "1.234"}`, `{"monthlyUsd": "5", "daily": "1"}`, ``} {
			if status, out := c.call("PUT", path, wrong); status != http.StatusBadRequest || at(out, "error") == nil || s.budgetOf(channel) != "12.50" {
				t.Errorf("%s with %s: %d %v", path, wrong, status, out)
			}
		}
		for _, none := range []string{`{"monthlyUsd": null}`, `{"monthlyUsd": ""}`} {
			s.limit(channel, "1")
			if out := c.must("PUT", path, none); at(out, "monthlyUsd") != nil || s.budgetOf(channel) != "" {
				t.Errorf("%s: %v", none, out)
			}
		}
	}
	if status, _ := c.call("GET", "/api/installations/"+team+"/channels/C0E2EC0009/budget", ""); status != http.StatusNotFound {
		t.Errorf("an unknown channel: %d", status)
	}
}
