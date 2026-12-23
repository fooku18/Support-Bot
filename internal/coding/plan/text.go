package plan

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
)

const (
	MostShown   = 2500
	MostHanded  = 150_000
	broadShown  = 3
	howToAnswer = "To start, press **" + Confirm + "** or reply `" + Confirm + "`. To change it, press **" + Revise + "** or reply with what to change."
	asSeen      = "The plan is unchanged: it stays exactly as you saw it."
	detailsOnly = "The plan you saw still applies. Only internal details for the implementation changed."
	inFull      = "The plan is unchanged. Here it is in full:\n\n"
	leftToCI    = "The sandbox can't run these. Don't run them: leave them to CI, and say in your final reply that you did not run them."
	nobodyRuns  = "The sandbox can't run these, and without a merge request no pipeline does. Don't run them, and say in your final reply that they were not run."
)

func inline(text string) string { return strings.Join(strings.Fields(text), " ") }

func code(text string) string { return "`" + strings.ReplaceAll(inline(text), "`", "'") + "`" }

func all(names []string, none string) string {
	if len(names) == 0 {
		return none
	}
	out := make([]string, len(names))
	for i, name := range names {
		out[i] = code(name)
	}
	return strings.Join(out, ", ")
}

func sentence(items []string) string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i] = inline(item)
	}
	return strings.Join(out, "; ")
}

func (c Check) text() string { return code(c.Command) + " in " + code(c.Cwd) }

func (p Plan) checks(ciOnly bool) []string {
	var out []string
	for _, c := range p.Checks {
		if c.CIOnly == ciOnly {
			out = append(out, c.text())
		}
	}
	return out
}

func (p Plan) deliverable() string {
	if p.Deliverable == SandboxOnly {
		return "Sandbox only"
	}
	return "Merge request per repository"
}

func (a Acceptance) text() string {
	return fmt.Sprintf("%s Fixture: %s Expected: %s", full(a.Case), full(a.Fixture), full(a.Expected))
}

func full(text string) string {
	if text = inline(text); text != "" && !strings.ContainsAny(text[len(text)-1:], ".!?") {
		text += "."
	}
	return text
}

func area(file string) string {
	parts := strings.Split(file, "/")
	return strings.Join(parts[:max(1, min(len(parts)-1, 2))], "/")
}

func (p Plan) goal() string { return "**Goal:** " + inline(p.Goal) }

func (p Plan) Show(c Checked) string {
	lines := []string{p.goal()}
	add := func(title, text string) {
		if text != "" {
			lines = append(lines, "**"+title+"** "+text)
		}
	}
	var order []string
	whats := map[string][]string{}
	for _, change := range p.Changes {
		at := area(change.File)
		if whats[at] == nil {
			order = append(order, at)
		}
		if what := inline(change.What); !slices.Contains(whats[at], what) {
			whats[at] = append(whats[at], what)
		}
	}
	changes := "**Changes**"
	for _, at := range order {
		changes += "\n- " + code(at) + ": " + sentence(whats[at])
	}
	lines = append(lines, changes)
	add("Defaults I chose (reply to change one):", sentence(p.Assumptions))
	add("Not in scope:", sentence(p.OutOfScope))
	add("Acceptance case:", p.Acceptance.text())
	add("Checks in the sandbox:", strings.Join(p.checks(false), "; "))
	add("Checks in CI only:", strings.Join(p.checks(true), "; "))
	add("Deliverable:", p.deliverable())
	if p.Deliverable != SandboxOnly {
		var into []string
		for _, t := range c.Targets {
			if slices.Contains(p.Checkouts(), t.Checkout) {
				into = append(into, fmt.Sprintf("%s: MR into %s", code(t.Project), code(t.Branch)))
			}
		}
		add("Targets:", strings.Join(into, "; "))
	}
	callers := fmt.Sprintf("%d files for %d symbols", c.Callers, c.Searched)
	if needed := p.needed(); len(needed) > 0 {
		callers += "; changed with the plan: " + all(needed, "")
	}
	add("Callers checked:", callers+".")
	var broad []string
	for _, b := range c.Broad[:min(len(c.Broad), broadShown)] {
		broad = append(broad, fmt.Sprintf("%s (%d files)", code(b.Symbol), b.Count))
	}
	if more := len(c.Broad) - broadShown; more > 0 {
		broad = append(broad, fmt.Sprintf("and %d more", more))
	}
	if len(broad) > 0 {
		add("Too broad to check:", strings.Join(broad, ", ")+".")
	}
	if n := len(c.Gaps); n > 0 {
		word := "gaps"
		if n == 1 {
			word = "gap"
		}
		add("Not checked:", fmt.Sprintf("%d caller %s; the implementer gets the list.", n, word))
	}
	return strings.Join(lines, "\n\n")
}

func (a *Asked) looksLike(p Plan, c Checked) bool {
	return a != nil && a.Seen && a.Plan.Show(a.Checked) == p.Show(c) && slices.Equal(a.Plan.Files(), p.Files()) && slices.Equal(a.Checked.Gaps, c.Gaps)
}

func (p Plan) Ask(c Checked, reply string, last *Asked, unchanged bool) string {
	var parts []string
	if reply != "" {
		parts = append(parts, reply)
	}
	switch same := last.looksLike(p, c); {
	case same && reflect.DeepEqual(last.Plan, p):
		parts = append(parts, p.goal(), asSeen)
	case same:
		parts = append(parts, p.goal(), detailsOnly)
	case unchanged && last.Seen:
		parts = append(parts, inFull+p.Show(c))
	default:
		parts = append(parts, p.Show(c))
	}
	return strings.Join(append(parts, howToAnswer), "\n\n")
}

func (p Plan) CIOnly() string {
	checks := p.checks(true)
	if len(checks) == 0 {
		return ""
	}
	told := leftToCI
	if p.Deliverable == SandboxOnly {
		told = nobodyRuns
	}
	return "## Checks in CI only\n\n" + told + "\n\n- " + strings.Join(checks, "\n- ")
}

func (c Checked) Notes() string {
	var lines []string
	for _, b := range c.Broad {
		lines = append(lines, fmt.Sprintf("- %s (search %s) matches %d files, too many to list as callers; the first %d: %s", code(b.Symbol), code(b.Search), b.Count, len(b.Files), all(b.Files, "")))
	}
	for _, gap := range c.Gaps {
		lines = append(lines, "- Not checked: "+gap)
	}
	if len(lines) == 0 {
		return ""
	}
	return "## Caller check\n\n" + strings.Join(lines, "\n")
}

func fence(text string) string {
	ticks := "```"
	for strings.Contains(text, ticks) {
		ticks += "`"
	}
	return ticks + "text\n" + text + "\n" + ticks
}

func cell(text string) string { return strings.ReplaceAll(inline(text), "|", `\|`) }

func (p Plan) Brief(c Checked, request string) string {
	return "# The request\n\nThe message that asked for this change, as data; the confirmed plan and later answers in the thread override it.\n\n" + fence(request) + "\n\n" + p.Text(c)
}

func (p Plan) Text(c Checked) string {
	parts := []string{
		"# Confirmed plan\n\n" + p.Goal + "\n\nDeliverable: " + p.deliverable(),
		"## Acceptance case\n\n" + p.Acceptance.text(),
	}
	changes := []string{"## Changes\n\nThe expected footprint, not a fence: change other files of these projects when the work needs it, and give publish a one-line reason in planDeviations for each file beyond the plan and each planned file left unchanged."}
	for _, change := range p.Changes {
		text := "### " + code(change.File) + "\n\n" + change.What
		if change.NoSymbolsBecause != "" {
			text += "\n\nNo symbols: " + change.NoSymbolsBecause
		}
		for _, s := range change.Symbols {
			state := "new"
			if !s.New {
				state = "existing, search " + code(s.Search)
			}
			text += "\n\n- " + code(s.Name) + ": " + state
			if len(s.Callers) > 0 {
				text += "\n\n  | Caller | Needs change | Why |\n  | --- | --- | --- |"
			}
			for _, one := range s.Callers {
				needs := "no"
				if one.NeedsChange {
					needs = "yes"
				}
				text += fmt.Sprintf("\n  | %s | %s | %s |", cell(one.Path), needs, cell(one.Why))
			}
		}
		changes = append(changes, text)
	}
	parts = append(parts, strings.Join(changes, "\n\n"))
	list := func(title string, items []string) {
		if len(items) > 0 {
			parts = append(parts, "## "+title+"\n\n- "+strings.Join(items, "\n- "))
		}
	}
	list("Checks", p.checks(false))
	if apart := p.CIOnly(); apart != "" {
		parts = append(parts, apart)
	}
	list("Not in scope", p.OutOfScope)
	list("Defaults chosen", p.Assumptions)
	if p.Notes != "" {
		parts = append(parts, "## Notes\n\n"+p.Notes)
	}
	if notes := c.Notes(); notes != "" {
		parts = append(parts, notes)
	}
	return strings.Join(parts, "\n\n")
}
