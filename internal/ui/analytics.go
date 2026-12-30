package ui

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/settings"
	"lumi/internal/usage"
)

const (
	usualDays       = 30
	shownVotes      = 50
	reportsOfPage   = 50
	modelsTab       = "models"
	writtenFeedback = "written-feedback"
)

func (u *UI) addAnalytics() {
	u.link(everywhere, member, "Analytics", "/analytics", "analytics")
	u.on("GET /analytics", member, u.analytics)
	u.on("POST /feedback/{id}/delete", admin, u.deleteReport)
	u.addCosts()
}

type places struct {
	spaces   []settings.Workspace
	channels []settings.Channel
}

func (u *UI) places(v *visit) (p places, err error) {
	if p.spaces, err = u.Settings.Workspaces(v.Context()); err != nil {
		return p, err
	}
	for _, w := range p.spaces {
		channels, err := u.Settings.Channels(v.Context(), w.TeamID)
		if err != nil {
			return p, err
		}
		p.channels = append(p.channels, channels...)
	}
	return p, nil
}

func (p places) workspace(team string) string {
	for _, w := range p.spaces {
		if w.TeamID == team {
			return shown(w)
		}
	}
	return team
}

func (p places) of(team, channel string) string {
	if channel == "" {
		return "Workspace " + p.workspace(team)
	}
	name := channel
	if settings.Profile(channel) == settings.DirectID {
		name = settings.DirectName
	}
	for _, c := range p.channels {
		if c.TeamID == team && c.ChannelID == channel && c.Name != "" {
			name = "#" + c.Name
		}
	}
	if len(p.spaces) > 1 {
		name = p.workspace(team) + " · " + name
	}
	return name
}

type choice struct {
	Value, Label string
	Chosen       bool
}

func (p places) choices(f usage.Filter) []choice {
	chosen, found := f.Team+"/"+f.Channel, f.Channel == ""
	out := []choice{{"", "All channels", found}}
	all := p.channels
	for _, w := range p.spaces {
		all = append(slices.Clip(all), settings.Channel{TeamID: w.TeamID, ChannelID: settings.DirectID})
	}
	for _, c := range all {
		one := choice{c.TeamID + "/" + c.ChannelID, p.of(c.TeamID, c.ChannelID), false}
		if c.Test {
			one.Label += " (test)"
		}
		one.Chosen = one.Value == chosen
		found = found || one.Chosen
		out = append(out, one)
	}
	if !found {
		out = append(out, choice{chosen, f.Channel, true})
	}
	return out
}

type view struct {
	usage.Filter
	Tab     string
	Reports int
}

func (w view) Address() string {
	q := url.Values{"from": {day(w.From)}, "to": {day(w.To)}}
	if w.Channel != "" {
		q.Set("channel", w.Team+"/"+w.Channel)
	}
	if w.Tests {
		q.Set("tests", "1")
	}
	if w.Tab != "" {
		q.Set("tab", w.Tab)
	}
	if w.Reports > 0 {
		q.Set("reports", strconv.Itoa(w.Reports))
	}
	return "/analytics?" + q.Encode()
}

func (w view) Of(team, channel string) string {
	w.Team, w.Channel, w.Tab, w.Reports = team, channel, "", 0
	return w.Address()
}

func (w view) with(tab string) string {
	w.Tab, w.Reports = tab, 0
	return w.Address()
}

func (w view) File(group string) string {
	return "/costs.csv?" + url.Values{"from": {day(w.From)}, "to": {day(w.To)}, "group": {group}}.Encode()
}

func (w view) Deletes(id int64) string {
	_, query, _ := strings.Cut(w.Address(), "?")
	return fmt.Sprintf("/feedback/%d/delete?%s", id, query)
}

var slackPlace = regexp.MustCompile(`^(T[A-Z0-9]{1,31})/(direct|[A-CE-Z0-9][A-Z0-9]{1,31})$`)

func (v *visit) view() (w view, err error) {
	if w.Range, err = v.days(); err != nil {
		return w, err
	}
	if given := v.FormValue("channel"); given != "" {
		m := slackPlace.FindStringSubmatch(given)
		if m == nil {
			return w, bad("channel must be the ID of a workspace and of a channel, such as T0123456789/C0123456789.")
		}
		w.Team, w.Channel = m[1], m[2]
	}
	switch w.Tab = v.FormValue("tab"); w.Tab {
	case "", modelsTab:
	default:
		return w, bad("tab must be " + modelsTab + " or empty.")
	}
	switch v.FormValue("tests") {
	case "":
	case "1":
		w.Tests = true
	default:
		return w, bad("tests must be 1 or empty.")
	}
	if given := v.FormValue("reports"); given != "" {
		if w.Reports, err = strconv.Atoi(given); err != nil || w.Reports < 0 || w.Reports > 1_000_000 {
			return w, bad("reports must be a number from 0 to 1000000.")
		}
	}
	return w, nil
}

func (v *visit) presets(w view) []link {
	var out []link
	for _, p := range []struct {
		title string
		days  int
	}{{"Today", 1}, {"Last 7 days", 7}, {"Last 30 days", usualDays}} {
		one := w
		one.Range, one.Reports = v.last(p.days), 0
		out = append(out, link{Title: p.title, Path: one.Address(), Current: one.Range == w.Range})
	}
	return out
}

func (v *visit) last(days int) usage.Range {
	today := v.today()
	return usage.Range{From: today.AddDate(0, 0, 1-days), To: today}
}

type analyticsPage struct {
	view
	known    places
	Presets  []link
	Channels []choice
	Figures  usage.Report
	Chart    *chart
	Kept     usage.Kept
	KeptDays int
	Budgets  []budgetRow
	Votes    []vote
	Written  []report
	Newer    string
	Older    string
}

func (p analyticsPage) Place(team, channel string) string { return p.known.of(team, channel) }

func (p analyticsPage) Busiest() int {
	most := 1
	for _, c := range p.Figures.Channels {
		most = max(most, c.Runs)
	}
	return most
}

type vote struct {
	settings.VotedAnswer
	Place, Why, Link string
}

type report struct {
	settings.Report
	Place, Link string
}

func slackLink(channel, ts, thread string) string {
	if ts == "" || settings.IsDirect(channel) {
		return ""
	}
	link := "https://slack.com/archives/" + channel + "/p" + strings.ReplaceAll(ts, ".", "")
	if thread != "" && thread != ts {
		link += "?" + url.Values{"thread_ts": {thread}, "cid": {channel}}.Encode()
	}
	return link
}

func why(counts map[string]int) string {
	var out []string
	for _, r := range settings.Reasons {
		switch n := counts[r.Key]; {
		case n > 1:
			out = append(out, fmt.Sprintf("%s (%d)", r.Label, n))
		case n == 1:
			out = append(out, r.Label)
		}
	}
	return strings.Join(out, ", ")
}

func (u *UI) analytics(v *visit) error {
	w, err := v.view()
	if err != nil {
		return err
	}
	known, err := u.places(v)
	if err != nil {
		return err
	}
	p := analyticsPage{view: w, known: known, Presets: v.presets(w), Channels: known.choices(w.Filter), KeptDays: usage.KeptDays}
	if p.Figures, err = u.Usage.Report(v.Context(), w.Filter); err != nil {
		return err
	}
	if w.Tab == modelsTab {
		p.Chart = costChart(w.Range, p.Figures.Costs)
		p.Kept, err = u.Usage.Kept(v.Context())
	} else {
		p.Chart = runsChart(w.Range, p.Figures.Runs)
		err = u.overviewTab(v, &p)
	}
	if err != nil {
		return err
	}
	tabs := []link{{Title: "Overview", Path: w.with(""), Current: w.Tab == ""}, {Title: "Cost and models", Path: w.with(modelsTab), Current: w.Tab == modelsTab}}
	return v.show("analytics", page{Title: "Analytics", Sub: "What the assistant does and what its model requests cost, by day in UTC. Costs are estimates from the list prices of the providers.", Tabs: tabs, Data: p})
}

func (u *UI) overviewTab(v *visit, p *analyticsPage) error {
	var err error
	if p.Budgets, err = u.budgets(v, p.known); err != nil {
		return err
	}
	voted, err := u.Settings.VotedAnswers(v.Context(), shownVotes)
	if err != nil {
		return err
	}
	for _, a := range voted {
		p.Votes = append(p.Votes, vote{a, p.known.of(a.TeamID, a.ChannelID), why(a.Reasons), slackLink(a.ChannelID, a.AnswerTS, a.ThreadTS)})
	}
	written, err := u.Settings.Reports(v.Context(), reportsOfPage+1, p.Reports)
	if err != nil {
		return err
	}
	if p.Reports > 0 {
		newer := p.view
		newer.Reports = max(0, p.Reports-reportsOfPage)
		p.Newer = newer.Address() + "#" + writtenFeedback
	}
	if len(written) > reportsOfPage {
		older := p.view
		older.Reports += reportsOfPage
		p.Older, written = older.Address()+"#"+writtenFeedback, written[:reportsOfPage]
	}
	for _, r := range written {
		p.Written = append(p.Written, report{r, p.known.of(r.TeamID, r.ChannelID), slackLink(r.ChannelID, r.ThreadTS, "")})
	}
	return nil
}

func (u *UI) deleteReport(v *visit) error {
	id, err := strconv.ParseInt(v.PathValue("id"), 10, 64)
	if err != nil {
		return errMissing
	}
	if err := u.Settings.DeleteReport(v.Context(), v.Actor(), id); err != nil {
		return err
	}
	return v.done("/analytics?"+v.URL.RawQuery+"#"+writtenFeedback, "Feedback deleted.")
}

type lately struct {
	usage.Totals
	Range   usage.Range
	Address string
}

func (u *UI) lately(v *visit) (lately, error) {
	w := view{Filter: usage.Filter{Range: v.last(7)}}
	totals, err := u.Usage.Totals(v.Context(), w.Filter)
	return lately{totals, w.Range, w.Address()}, err
}

func purpose(name string) string {
	switch name {
	case "run":
		return "Runs"
	case "decide":
		return "Deciding whether a message was meant for the assistant"
	case "review":
		return "Reviewing changes to code"
	case "ask":
		return "Questions of an operator (lumi ask)"
	}
	return name
}
