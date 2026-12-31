package plan_test

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"lumi/internal/coding/plan"
	"lumi/internal/sandbox"
	"lumi/internal/spec"
)

func price() plan.Plan {
	return plan.Plan{
		Goal:       "Show prices with two decimals.",
		Acceptance: plan.Acceptance{Case: "The cart shows 1.50", Fixture: "a cart with one item", Expected: "two decimals"},
		Changes: []plan.Change{
			{File: "app/src/price.ts", What: "formatPrice rounds to cents", Symbols: []plan.Symbol{{Name: "formatPrice", Search: "formatPrice(", Callers: []plan.Caller{{Path: "app/src/cart.ts", Why: "shows what it gets"}}}}},
			{File: "app/docs/price.md", What: "describe it", NoSymbolsBecause: "it is documentation only"},
		},
		Checks:      []plan.Check{{Cwd: "app", Command: "npm test"}},
		Assumptions: []string{"round half up"},
		Notes:       "the shop rounds elsewhere",
	}
}

func finds(files ...string) plan.Search {
	return func(string) (sandbox.Referring, error) {
		return sandbox.Referring{Files: files, Count: len(files)}, nil
	}
}

func lacks(t *testing.T, what string, got []string, wanted ...string) {
	t.Helper()
	if len(got) != len(wanted) {
		t.Errorf("%s: got %q, want %d", what, got, len(wanted))
		return
	}
	for i, words := range wanted {
		if !strings.Contains(got[i], words) {
			t.Errorf("%s: %q lacks %q", what, got[i], words)
		}
	}
}

func TestWhatAPlanLacksIsNamedAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-12")
	p := price()
	p.Changes = append(p.Changes,
		plan.Change{File: "other/a.ts", What: "x", Symbols: []plan.Symbol{{Name: "a", New: true}}},
		plan.Change{File: "app", What: "x", NoSymbolsBecause: "the whole project is meant"},
		plan.Change{File: "app/b.ts", What: "x"},
		plan.Change{File: "app/c.ts", What: "x", Symbols: []plan.Symbol{{Name: "c", Callers: []plan.Caller{{Path: "../etc/passwd"}}}}},
	)
	p.Checks = append(p.Checks, plan.Check{Cwd: "gone/x", Command: "make"})
	got := p.Clean().Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts"))
	lacks(t, "problems", got.Problems,
		"change `other/a.ts` must be a path <checkout>/<file> in a cloned checkout; the cloned checkouts are `app`",
		"change `app` must be", "check cwd `gone/x`", "change `app/b.ts` names no symbols", "caller of symbol `c` in `app/c.ts`: `etc/passwd`", "symbol `c` in `app/c.ts` exists already, so give its search")
	fine := price()
	fine.Changes[0].File, fine.Checks[0].Cwd = " /workspace/app/src/./price.ts", "/workspace/app/"
	if got := fine.Clean().Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts")); len(got.Problems)+len(got.Gaps) > 0 || got.Callers != 1 || got.Searched != 1 {
		t.Errorf("a complete plan gives %+v", got)
	}
}

func TestEveryCallerIsNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-13")
	p := price()
	p.Changes[0].Symbols[0].Callers[0].NeedsChange = true
	got := p.Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts", "app/src/mail.ts", "shop/list.ts"))
	lacks(t, "gaps", got.Gaps, "caller `app/src/cart.ts` needs a change, so add it to changes", "its search `formatPrice(` also matches `app/src/mail.ts`, `shop/list.ts`. Read each")
	lacks(t, "nothing found", price().Check([]string{"app"}, finds()).Gaps, "matches no file at the base commit")
	lacks(t, "a broken search", price().Check([]string{"app"}, func(string) (sandbox.Referring, error) { return sandbox.Referring{}, errors.New("no") }).Gaps, "could not run, so its callers are not checked")
	if text := p.Show(got); !strings.Contains(text, "**Not checked:** 2 caller gaps") || !strings.Contains(p.Brief(got, "r"), "- Not checked: symbol `formatPrice`") {
		t.Errorf("the gaps are not told: %s", text)
	}
}

func greeting(search string, callers ...plan.Caller) plan.Plan {
	p := price()
	p.Changes = []plan.Change{{File: "app/lib/greet.sh", What: "greet says the name", Symbols: []plan.Symbol{{Name: "greet", Search: search, Callers: callers}}}}
	return p
}

func TestBracketsAtTheEndOfASearchHideNoCaller(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-39")
	files := map[string]string{"app/bin/hello.sh": "greet \"$1\"\n", "app/lib/greet.sh": "greet() {\n"}
	var searched string
	search := func(text string) (sandbox.Referring, error) {
		searched = text
		var found []string
		for _, file := range slices.Sorted(maps.Keys(files)) {
			if strings.Contains(files[file], text) {
				found = append(found, file)
			}
		}
		return sandbox.Referring{Files: found, Count: len(found)}, nil
	}
	caller := plan.Caller{Path: "app/bin/hello.sh", Why: "greets the user"}
	for _, text := range []string{"greet", "greet()", " greet() ", "greet ()"} {
		got := greeting(text).Check([]string{"app"}, search)
		lacks(t, text+" without its caller", got.Gaps, "its search `greet` also matches `app/bin/hello.sh`. Read each")
		if got := greeting(text, caller).Check([]string{"app"}, search); len(got.Problems)+len(got.Gaps) > 0 || got.Callers != 1 || got.Searched != 1 {
			t.Errorf("%q with its caller gives %+v", text, got)
		}
	}
	for _, text := range []string{"()", " () "} {
		searched = "nothing"
		lacks(t, text, greeting(text).Check([]string{"app"}, search).Problems, "exists already, so give its search")
		if searched != "nothing" {
			t.Errorf("%q is searched as %q", text, searched)
		}
	}
	for text, want := range map[string]string{"greet(": "greet(", "greet()()": "greet()", "greet().then": "greet().then", "/api/greet": "/api/greet", "greet.sent": "greet.sent", "on()": "on"} {
		if greeting(text).Check([]string{"app"}, search); searched != want {
			t.Errorf("%q is searched as %q, want %q", text, searched, want)
		}
	}
}

func TestATextFoundEverywhereIsTooBroad(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-14")
	files := func(n int) (out []string) {
		for i := range n {
			out = append(out, fmt.Sprintf("app/%d.ts", i))
		}
		return out
	}
	got := price().Check([]string{"app"}, finds(files(26)...))
	if len(got.Gaps) != 0 || len(got.Broad) != 1 || !strings.Contains(price().Show(got), "**Too broad to check:** `formatPrice` (26 files).") {
		t.Errorf("26 files give %+v", got)
	}
	if got := price().Check([]string{"app"}, finds(files(25)...)); len(got.Gaps) != 1 || len(got.Broad) != 0 {
		t.Errorf("25 files give %+v", got)
	}
	if notes := got.Notes(); !strings.Contains(notes, "matches 26 files, too many to list as callers; the first 26: `app/0.ts`") {
		t.Errorf("the implementer reads %q", notes)
	}
}

func TestThePlanAsItIsShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-5")
	p := price()
	p.Changes[0].What = "round\n<!here> to `cents`"
	p.OutOfScope = []string{"other currencies"}
	checked := p.Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts"))
	want := strings.Join([]string{
		"**Goal:** Show prices with two decimals.",
		"**Changes**\n- `app/src`: round <!here> to `cents`\n- `app/docs`: describe it",
		"**Defaults I chose (reply to change one):** round half up",
		"**Not in scope:** other currencies",
		"**Acceptance case:** The cart shows 1.50. Fixture: a cart with one item. Expected: two decimals.",
		"**Checks in the sandbox:** `npm test` in `app`",
		"**Deliverable:** Merge request per repository",
		"**Targets:** `group/app`: MR into `main`",
		"**Callers checked:** 1 files for 1 symbols.",
		howTo,
	}, "\n\n")
	checked.Targets = []plan.Target{{Checkout: "app", Project: "group/app", Branch: "main"}, {Checkout: "api", Project: "group/api", Branch: "main"}}
	if got := p.Ask(checked, "", nil, false); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
	p.Deliverable = plan.SandboxOnly
	if got := p.Show(checked); strings.Contains(got, "MR into") || !strings.Contains(got, "**Deliverable:** Sandbox only") {
		t.Errorf("a plan for the sandbox alone shows\n%s", got)
	}
}

const howTo = "To start, press **Confirm plan** or reply `Confirm plan`. To change it, press **Change it** or reply with what to change."

func TestAPlanIsRepeatedWhenPeopleCouldSeeAChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-32")
	const (
		same    = "No.\n\n**Goal:** Show prices with two decimals.\n\nThe plan is unchanged: it stays exactly as you saw it.\n\n" + howTo
		details = "No.\n\n**Goal:** Show prices with two decimals.\n\nThe plan you saw still applies. Only internal details for the implementation changed.\n\n" + howTo
	)
	checked := price().Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts"))
	checked.Targets = []plan.Target{{Checkout: "app", Project: "group/app", Branch: "main"}}
	for name, c := range map[string]struct {
		edit func(p *plan.Plan, c *plan.Checked, last *plan.Asked)
		want string
	}{
		"the same plan":   {func(*plan.Plan, *plan.Checked, *plan.Asked) {}, same},
		"other notes":     {func(p *plan.Plan, _ *plan.Checked, _ *plan.Asked) { p.Notes = "ask the shop" }, details},
		"nobody saw it":   {func(_ *plan.Plan, _ *plan.Checked, last *plan.Asked) { last.Seen = false }, ""},
		"another default": {func(p *plan.Plan, _ *plan.Checked, _ *plan.Asked) { p.Assumptions = []string{"round down"} }, ""},
		"another file":    {func(p *plan.Plan, _ *plan.Checked, _ *plan.Asked) { p.Changes[1].File = "app/docs/prices.md" }, ""},
		"another branch": {func(_ *plan.Plan, c *plan.Checked, _ *plan.Asked) {
			c.Targets = []plan.Target{{Checkout: "app", Project: "group/app", Branch: "release"}}
		}, ""},
		"a new gap": {func(_ *plan.Plan, c *plan.Checked, _ *plan.Asked) { c.Gaps = []string{"one"} }, ""},
		"a gap for another": {func(_ *plan.Plan, c *plan.Checked, last *plan.Asked) {
			c.Gaps, last.Checked.Gaps = []string{"one"}, []string{"two"}
		}, ""},
	} {
		p, now, last := price(), checked, plan.Asked{Plan: price(), Checked: checked, Seen: true}
		c.edit(&p, &now, &last)
		for unchanged, opening := range map[bool]string{true: "The plan is unchanged. Here it is in full:\n\n", false: ""} {
			want := c.want
			if !last.Seen {
				opening = ""
			}
			if want == "" {
				want = "No.\n\n" + opening + p.Show(now) + "\n\n" + howTo
			}
			if got := p.Ask(now, "No.", &last, unchanged); got != want {
				t.Errorf("%s: got\n%s\nwant\n%s", name, got, want)
			}
		}
	}
}

func TestChecksThatOnlyCICanRunStandApart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-34")
	p := price()
	p.Checks = append(p.Checks, plan.Check{Cwd: "app/ios", Command: "xcodebuild test", CIOnly: true})
	if got := p.Show(plan.Checked{}); !strings.Contains(got, "\n\n**Checks in the sandbox:** `npm test` in `app`\n\n**Checks in CI only:** `xcodebuild test` in `app/ios`\n\n") {
		t.Errorf("people read\n%s", got)
	}
	const apart = "## Checks\n\n- `npm test` in `app`\n\n## Checks in CI only\n\n%s\n\n- `xcodebuild test` in `app/ios`\n\n## Defaults chosen"
	if got, want := p.Text(plan.Checked{}), fmt.Sprintf(apart, "The sandbox can't run these. Don't run them: leave them to CI, and say in your final reply that you did not run them."); !strings.Contains(got, want) {
		t.Errorf("the implementer reads\n%s\nand not\n%s", got, want)
	}
	p.Deliverable = plan.SandboxOnly
	if got, want := p.Text(plan.Checked{}), fmt.Sprintf(apart, "The sandbox can't run these, and without a merge request no pipeline does. Don't run them, and say in your final reply that they were not run."); !strings.Contains(got, want) {
		t.Errorf("without a merge request the implementer reads\n%s\nand not\n%s", got, want)
	}
	p.Checks = p.Checks[1:]
	if got := p.Show(plan.Checked{}) + p.Text(plan.Checked{}); strings.Contains(got, "Checks in the sandbox") || strings.Contains(got, "## Checks\n") {
		t.Errorf("a plan with no check for the sandbox reads\n%s", got)
	}
	if got := price().Show(plan.Checked{}) + price().Text(plan.Checked{}); strings.Contains(got, "CI only") {
		t.Errorf("a plan with no check for CI reads\n%s", got)
	}
}

func TestTheImplementerReadsEverything(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-18")
	p := price()
	p.Changes[0].Symbols[0].Callers[0].Why = "a | b"
	text := p.Brief(p.Check([]string{"app"}, finds("app/src/price.ts", "app/src/cart.ts")), "round it ```please```")
	for _, want := range []string{
		"````text\nround it ```please```\n````", "Show prices with two decimals.", "### `app/src/price.ts`\n\nformatPrice rounds to cents", "- `formatPrice`: existing, search `formatPrice(`",
		`| app/src/cart.ts | no | a \| b |`, "No symbols: it is documentation only", "## Checks\n\n- `npm test` in `app`", "## Defaults chosen\n\n- round half up", "## Notes\n\nthe shop rounds elsewhere",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("%s\nlacks %q", text, want)
		}
	}
}

func TestWhatConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-6")
	for answer, want := range map[string]bool{
		"Confirm plan": true, "confirm PLAN": true, "`Confirm plan`": true, "\n <@U0E2EP0001>  Confirm plan\nand use yarn": true, "Confirm plan *Sent using* <@U0E2EP0009|app>": true, "Confirm plan.": true,
		"Confirm plan, but use yarn": false, "Confirm": false, "I do not Confirm plan": false, "Change it": false, "": false, "Confirm plan <@U0E2EP0001>": false, "please\nConfirm plan": false, "Confirm planning": false,
	} {
		if got, _ := plan.Confirms(answer); got != want {
			t.Errorf("%q confirms: %v", answer, got)
		}
	}
	if _, more := plan.Confirms("Confirm plan\nand use yarn"); more != "and use yarn" {
		t.Errorf("the second line is %q", more)
	}
}

func TestWhatIsBeyondThePlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-11")
	p := price()
	got := p.Beyond([]string{"app/src/old.ts"}, "app", []string{"src/price.ts", "src/new.ts", "src/old.ts", "package-lock.json", "dist/x.min.js"})
	want := []plan.Deviation{{File: "app/docs/price.md", Note: "planned, unchanged"}, {File: "app/src/new.ts", Note: "not in the plan"}}
	if !slices.Equal(got, want) {
		t.Errorf("got %+v, want %+v", got, want)
	}
	if got := p.Beyond(nil, "api", nil); len(got) != 0 {
		t.Errorf("the files of another checkout count: %+v", got)
	}
}
