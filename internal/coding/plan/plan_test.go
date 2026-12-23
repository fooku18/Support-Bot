package plan_test

import (
	"errors"
	"fmt"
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
	if text := p.Ask(got, nil); !strings.Contains(text, "**Not checked:** 2 caller gaps") || !strings.Contains(p.Brief(got, "r"), "- Not checked: symbol `formatPrice`") {
		t.Errorf("the gaps are not told: %s", text)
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
	if len(got.Gaps) != 0 || len(got.Broad) != 1 || !strings.Contains(price().Ask(got, nil), "**Too broad to check:** `formatPrice` (26 files).") {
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
		"**Deliverable:** Merge request per repository",
		"**Targets:** `group/app`: MR into `main`",
		"**Changes**\n- `app/src`: round <!here> to `cents`\n- `app/docs`: describe it",
		"**Acceptance case:** The cart shows 1.50. Fixture: a cart with one item. Expected: two decimals.",
		"**Checks:** `npm test` in `app`",
		"**Not in scope:** other currencies",
		"**Defaults I chose (reply to change one):** round half up",
		"**Callers checked:** 1 files for 1 symbols.",
		"To start, press **Confirm plan** or reply `Confirm plan`. To change it, press **Change it** or reply with what to change.",
	}, "\n\n")
	if got := p.Ask(checked, []plan.Target{{Checkout: "app", Project: "group/app", Branch: "main"}, {Checkout: "api", Project: "group/api", Branch: "main"}}); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
	p.Deliverable = plan.SandboxOnly
	if got := p.Ask(checked, []plan.Target{{Checkout: "app", Project: "group/app", Branch: "main"}}); strings.Contains(got, "MR into") || !strings.Contains(got, "**Deliverable:** Sandbox only") {
		t.Errorf("a plan for the sandbox alone shows\n%s", got)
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
