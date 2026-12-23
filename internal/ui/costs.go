package ui

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"lumi/internal/usage"
)

const costsFile = "GET /costs.csv"

func (u *UI) addCosts() {
	u.api("GET /api/costs", u.apiCosts)
	u.routes = append(u.routes, route{costsFile, member})
	u.mux.HandleFunc(costsFile, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			u.called(w, r, func(c *call) error { return u.costs(c.visit) })
			return
		}
		u.visited(w, r, member, u.costs)
	})
}

type ledger struct {
	usage.Range
	Group usage.Group
	Total usage.Sums
	Rows  []usage.Entry
}

func (u *UI) ledger(v *visit) (l ledger, err error) {
	if l.Range, err = v.days(); err != nil {
		return l, err
	}
	name := v.FormValue("group")
	if name == "" {
		name = usage.Groups[0].Name
	}
	known := false
	if l.Group, known = usage.FindGroup(name); !known {
		var names []string
		for _, g := range usage.Groups {
			names = append(names, g.Name)
		}
		return l, bad("group must be one of " + strings.Join(names, ", ") + ".")
	}
	l.Total, l.Rows, err = u.Usage.Ledger(v.Context(), l.Range, l.Group)
	return l, err
}

func cell(text string) string {
	if text != "" && strings.ContainsRune("=+-@\t\r\n", rune(text[0])) {
		return "'" + text
	}
	return text
}

func (u *UI) costs(v *visit) error {
	l, err := u.ledger(v)
	if err != nil {
		return err
	}
	var out bytes.Buffer
	file := csv.NewWriter(&out)
	file.UseCRLF = true
	file.Write(append(append([]string{}, l.Group.Keys...), "label", "requests", "completed_requests", "failed_requests", "interrupted_requests",
		"input_tokens", "output_tokens", "agent_model_estimate_usd", "priced_steps", "steps"))
	for _, e := range l.Rows {
		var row []string
		for _, text := range append(append([]string{}, e.Key...), e.Label()) {
			row = append(row, cell(text))
		}
		cost := ""
		if e.USD != nil {
			cost = strconv.FormatFloat(*e.USD, 'f', -1, 64)
		}
		file.Write(append(row, strconv.Itoa(e.Requests), strconv.Itoa(e.Completed), strconv.Itoa(e.Failed), strconv.Itoa(e.Interrupted),
			strconv.FormatInt(e.Read, 10), strconv.FormatInt(e.Written, 10), cost, strconv.Itoa(e.Priced), strconv.Itoa(e.Measured)))
	}
	if file.Flush(); file.Error() != nil {
		return file.Error()
	}
	v.w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="costs-%s-%s-%s.csv"`, l.Group.Name, day(l.From), day(l.To)))
	return v.write("text/csv; charset=utf-8", out.Bytes())
}

type sumsView struct {
	Steps               int      `json:"steps"`
	PricedSteps         int      `json:"pricedSteps"`
	StepUSD             *float64 `json:"stepUsd"`
	Requests            int      `json:"requests"`
	CompletedRequests   int      `json:"completedRequests"`
	FailedRequests      int      `json:"failedRequests"`
	InterruptedRequests int      `json:"interruptedRequests"`
	InputTokens         int64    `json:"inputTokens"`
	OutputTokens        int64    `json:"outputTokens"`
}

func viewSums(s usage.Sums) sumsView {
	return sumsView{s.Measured, s.Priced, s.USD, s.Requests, s.Completed, s.Failed, s.Interrupted, s.Read, s.Written}
}

type costRowView struct {
	Key    map[string]*string `json:"key"`
	Label  string             `json:"label"`
	Detail *string            `json:"detail"`
	sumsView
}

type costsView struct {
	GeneratedAt int64         `json:"generatedAt"`
	From        string        `json:"from"`
	To          string        `json:"to"`
	Group       string        `json:"group"`
	Totals      sumsView      `json:"totals"`
	Rows        []costRowView `json:"rows"`
	Ledger      ledgerView    `json:"ledger"`
}

type ledgerView struct {
	RequestRows    int     `json:"requestRows"`
	LastReceivedAt *int64  `json:"lastReceivedAt"`
	FirstDay       *string `json:"firstDay"`
	RetentionDays  int     `json:"retentionDays"`
}

func (u *UI) apiCosts(c *call) (any, error) {
	l, err := u.ledger(c.visit)
	if err != nil {
		return nil, err
	}
	kept, err := u.Usage.Kept(c.Context())
	if err != nil {
		return nil, err
	}
	known, err := u.places(c.visit)
	if err != nil {
		return nil, err
	}
	out := costsView{
		GeneratedAt: u.Now().UnixMilli(), From: day(l.From), To: day(l.To), Group: l.Group.Name, Totals: viewSums(l.Total), Rows: make([]costRowView, 0, len(l.Rows)),
		Ledger: ledgerView{RequestRows: kept.Requests, RetentionDays: usage.KeptDays},
	}
	if kept.First != nil {
		first, last := day(*kept.First), kept.Last.UnixMilli()
		out.Ledger.FirstDay, out.Ledger.LastReceivedAt = &first, &last
	}
	for _, e := range l.Rows {
		row := costRowView{Key: map[string]*string{}, Label: e.Label(), sumsView: viewSums(e.Sums)}
		for i, name := range l.Group.Keys {
			row.Key[name] = orNull(e.Key[i])
		}
		if l.Group.Name == "channel" && e.Key[0] != "" {
			detail := known.workspace(e.Key[0]) + " · " + strings.Join(e.Key, "/")
			row.Detail = &detail
		}
		out.Rows = append(out.Rows, row)
	}
	return out, nil
}

func (v *visit) today() time.Time { return v.Now().UTC().Truncate(24 * time.Hour) }

func (v *visit) days() (usage.Range, error) {
	wrong := false
	read := func(name string, otherwise time.Time) time.Time {
		given := v.FormValue(name)
		if given == "" {
			return otherwise
		}
		t, err := time.Parse(time.DateOnly, given)
		wrong = wrong || err != nil
		return t
	}
	to := read("to", v.today())
	r := usage.Range{From: read("from", to.AddDate(0, 0, 1-usualDays)), To: to}
	if wrong || r.From.After(r.To) {
		return r, bad("from and to must be days such as 2026-11-30, and from must not be after to.")
	}
	return r, nil
}
