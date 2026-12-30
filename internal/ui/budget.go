package ui

import (
	"fmt"

	"lumi/internal/settings"
)

func (u *UI) addBudgets() {
	const team, channel = "/workspaces/{team}", "/channels/{channel}"
	u.addCard("defaults", "budget", u.budget)
	u.addCard("channel-settings", "budget", u.budget)
	u.on("POST "+team+"/budget", admin, u.saveBudget)
	u.on("POST "+team+channel+"/budget", admin, u.saveBudget)
	for _, path := range []string{"/api/installations/{team}/budget", "/api/installations/{team}" + channel + "/budget"} {
		u.api("GET "+path, u.apiBudget)
		u.api("PUT "+path, u.apiSetBudget)
	}
}

type budgetRow struct {
	settings.Budget
	Place, Path string
}

func (b budgetRow) Bar() int { return int(min(100, b.Percent)) }

func (b budgetRow) Share() string { return fmt.Sprintf("%d%%", int(min(999, b.Percent))) }

func (b budgetRow) Priced() string {
	if b.Budget.Priced == b.Measured {
		return ""
	}
	return ofPriced(b.Budget.Priced, b.Measured)
}

func (b budgetRow) Says() string {
	if b.USD == "" {
		return fmt.Sprintf("%s spent in %s, no budget", usd(b.Spent), b.Month.Format("2006-01"))
	}
	return fmt.Sprintf("%s of $%s spent in %s", usd(b.Spent), grouped(b.USD), b.Month.Format("2006-01"))
}

func budgetPage(team, channel string) string {
	if channel == "" {
		return workspaces + "/" + team + "/defaults#budget"
	}
	return tabOf(workspaces+"/"+team, channel, "settings") + "#budget"
}

func (u *UI) budgets(v *visit, p places) ([]budgetRow, error) {
	all, err := u.Settings.Budgets(v.Context())
	out := make([]budgetRow, 0, len(all))
	for _, b := range all {
		if b.ChannelID == settings.DirectID && !v.Session.Admin {
			continue
		}
		out = append(out, budgetRow{b, p.of(b.TeamID, b.ChannelID), budgetPage(b.TeamID, b.ChannelID)})
	}
	return out, err
}

func (u *UI) budget(v *visit) (any, error) {
	b, err := u.Settings.Budget(v.Context(), v.Workspace.TeamID, v.PathValue("channel"))
	return budgetRow{Budget: b}, err
}

func (u *UI) saveBudget(v *visit) error {
	team, channel := v.Workspace.TeamID, v.PathValue("channel")
	show := u.defaults
	if channel != "" {
		show = u.channelSettings
	}
	if !v.PostForm.Has("monthlyUsd") || !v.PostForm.Has("seen") {
		return v.again(bad("The form is not complete, so nothing was changed."), show)
	}
	seen := v.PostFormValue("seen")
	changed, err := u.Settings.SetBudget(v.Context(), v.Actor(), team, channel, v.PostFormValue("monthlyUsd"), &seen)
	if err != nil {
		return v.again(err, show)
	}
	now, err := u.Settings.Budget(v.Context(), team, channel)
	if err != nil {
		return err
	}
	notice := "Nothing was changed."
	switch {
	case changed && now.USD == "":
		notice = "Monthly budget removed."
	case changed:
		notice = "Monthly budget set to $" + grouped(now.USD) + "."
	}
	return v.done(budgetPage(team, channel), notice)
}

type budgetView struct {
	MonthlyUSD  *string `json:"monthlyUsd"`
	Month       string  `json:"month"`
	ResetsAt    string  `json:"resetsAt"`
	SpentUSD    float64 `json:"spentUsd"`
	Steps       int     `json:"steps"`
	PricedSteps int     `json:"pricedSteps"`
	Exhausted   bool    `json:"exhausted"`
}

func (u *UI) apiBudget(c *call) (any, error) {
	b, err := u.Settings.Budget(c.Context(), c.Workspace.TeamID, c.PathValue("channel"))
	return budgetView{orNull(b.USD), b.Month.Format("2006-01"), b.Ends().Format("2006-01-02T15:04:05Z"), b.Spent, b.Measured, b.Priced, b.UsedUp}, err
}

func (u *UI) apiSetBudget(c *call) (any, error) {
	in, err := body[struct{ MonthlyUSD maybe }](c)
	if err == nil && !in.MonthlyUSD.Set {
		err = bad("Set monthlyUsd to an amount such as \"50\" or \"49.99\", or to null for no budget.")
	}
	if err != nil {
		return nil, err
	}
	if _, err := u.Settings.SetBudget(c.Context(), c.Actor, c.Workspace.TeamID, c.PathValue("channel"), in.MonthlyUSD.Value, nil); err != nil {
		return nil, err
	}
	return u.apiBudget(c)
}
