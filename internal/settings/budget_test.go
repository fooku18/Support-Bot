package settings_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b bench) budgets() {
	b.Helper()
	for _, id := range []string{channel, second} {
		b.must(b.TurnOn(b.Context(), admin, settings.Place{TeamID: team, ChannelID: id, Name: id}))
	}
}

func (b bench) spend(where string, at time.Time, tokens int, usd any) {
	b.Helper()
	_, err := b.db.Exec(b.Context(), `insert into model_requests (at, purpose, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, usd)
		values ($1, 'run', $2, $3, '', '', '', '', '', '', 'failed', 200, 1, $4, 0, 0, 0, 0, $5)`, at, team, where, tokens, usd)
	b.must(err)
}

func (b bench) month() time.Time {
	b.Helper()
	var start time.Time
	b.must(b.db.QueryRow(b.Context(), "select date_trunc('month', now())").Scan(&start))
	return start
}

func (b bench) set(channel, usd string) {
	b.Helper()
	_, err := b.SetBudget(b.Context(), admin, team, channel, usd, nil)
	b.must(err)
}

func (b bench) usedUp(channel string) string {
	b.Helper()
	err := settings.WithinBudget(b.Context(), b.db, team, channel)
	if used, ok := errors.AsType[*settings.UsedUp](err); ok {
		return used.Scope()
	}
	b.must(err)
	return ""
}

func (b bench) budget(channel string) settings.Budget {
	b.Helper()
	got, err := b.Budget(b.Context(), team, channel)
	b.must(err)
	return got
}

func TestWhatABudgetCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-2")
	b := newBench(t)
	b.budgets()
	b.must(b.MarkTest(t.Context(), admin, team, second, true))
	month := b.month()
	b.spend(channel, month, 10, 0.1)
	b.spend(channel, month.AddDate(0, 1, 0).Add(-time.Second), 10, 0.19)
	b.spend(channel, month, 10, nil)
	b.spend(channel, month, 0, nil)
	b.spend(channel, month.Add(-time.Second), 10, 7)
	b.spend(second, month, 10, 1)
	b.spend("", month, 10, 0.01)
	if got := b.budget(channel); got.Spent != 0.29 || got.Measured != 3 || got.Priced != 2 || got.USD != "" || got.UsedUp || !got.Month.Equal(month) {
		t.Errorf("the channel: %+v", got)
	}
	if got := b.budget(""); got.Spent != 1.3 || got.Measured != 5 || got.Priced != 4 {
		t.Errorf("the workspace: %+v", got)
	}
}

func TestWhenABudgetIsUsedUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-11")
	b := newBench(t)
	b.budgets()
	b.spend(channel, b.month(), 10, 0.1)
	b.spend(channel, b.month(), 10, 0.19)
	b.spend(second, b.month(), 10, 1)
	for _, c := range []struct{ workspace, channel, first, other string }{
		{"", "", "", ""},
		{"", "0.30", "", ""},
		{"", "0.29", "channel", ""},
		{"1.29", "0.30", "workspace", "workspace"},
		{"1.29", "0.29", "channel", "workspace"},
		{"1.30", "", "", ""},
		{"0", "", "workspace", "workspace"},
		{"", "", "", ""},
	} {
		b.set("", c.workspace)
		b.set(channel, c.channel)
		if first, other := b.usedUp(channel), b.usedUp(second); first != c.first || other != c.other {
			t.Errorf("with %q for the workspace and %q for the channel: %q and %q", c.workspace, c.channel, first, other)
		}
	}
	_, err := b.db.Exec(t.Context(), "update model_requests set at = at - interval '1 second'")
	b.must(err)
	b.set("", "0.01")
	if used := b.usedUp(channel); used != "" {
		t.Errorf("the spend of last month uses up the budget of the %s", used)
	}
}

func TestChangingABudget(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-3", "BUD-12", "BUD-13")
	b := newBench(t)
	b.budgets()
	for given, stored := range map[string]string{"50": "50.00", " $50.5 ": "50.50", "0049.99": "49.99", "0": "0.00", "1000000.00": "1000000.00", " ": ""} {
		b.set(channel, given)
		if got := b.budget(channel); got.USD != stored {
			t.Errorf("%q is stored as %q", given, got.USD)
		}
	}
	b.set(channel, "7")
	for _, given := range []string{"-1", "1.234", "1,000", "ten", "1e3", "1000000.01", "1000001", ".5", "$", "$ 5", "50 60"} {
		if _, err := b.SetBudget(t.Context(), admin, team, channel, given, nil); err == nil || b.budget(channel).USD != "7.00" {
			t.Errorf("%q is taken: %v", given, err)
		} else if _, ok := errors.AsType[*settings.Invalid](err); !ok {
			t.Errorf("%q: %v", given, err)
		}
	}
	for _, id := range [][2]string{{"T0000000000", ""}, {team, "C0000000000"}} {
		if _, err := b.SetBudget(t.Context(), admin, id[0], id[1], "1", nil); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("a budget of nothing: %v", err)
		}
		if _, err := b.Budget(t.Context(), id[0], id[1]); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("the budget of nothing: %v", err)
		}
	}
	seen := "50.00"
	if _, err := b.SetBudget(t.Context(), admin, team, channel, "9", &seen); err == nil || b.budget(channel).USD != "7.00" {
		t.Errorf("a save on an old amount: %v", err)
	}
	seen = "7.00"
	if _, err := b.SetBudget(t.Context(), admin, team, channel, "9", &seen); err != nil {
		t.Error(err)
	}
	if changed, err := b.SetBudget(t.Context(), admin, team, channel, "9.0", nil); changed || err != nil {
		t.Errorf("the same amount again: %v %v", changed, err)
	}
	b.set("", "0")
	list, err := b.Changes(t.Context(), 2)
	b.must(err)
	if list[0].Action != "workspace.budget" || list[0].Target != team || string(list[0].Detail) != `{"to": "0.00", "from": ""}` {
		t.Errorf("recorded %s %s %s", list[0].Action, list[0].Target, list[0].Detail)
	}
	if list[1].Action != "channel.budget" || list[1].Target != team+"/"+channel || string(list[1].Detail) != `{"to": "9.00", "from": "7.00"}` {
		t.Errorf("recorded %s %s %s", list[1].Action, list[1].Target, list[1].Detail)
	}
}

func TestABudgetBesideAChangeOfSkills(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-3")
	b := newBench(t)
	b.budgets()
	tx, err := b.db.Begin(t.Context())
	b.must(err)
	defer tx.Rollback(t.Context())
	_, err = tx.Exec(t.Context(), "select 1 from workspaces where team_id = $1 for update", team)
	b.must(err)
	done := make(chan error)
	go func() {
		_, err := b.SetBudget(t.Context(), admin, team, channel, "5", nil)
		done <- err
	}()
	for waiting := false; !waiting; {
		b.must(b.db.QueryRow(t.Context(), "select exists (select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock')").Scan(&waiting))
	}
	if _, err := tx.Exec(t.Context(), "select 1 from channels where team_id = $1 and channel_id = $2 for update nowait", team, channel); err != nil {
		t.Errorf("the budget holds the channel while it waits for the workspace: %v", err)
	}
	b.must(tx.Rollback(t.Context()))
	b.must(<-done)
	if got := b.budget(channel).USD; got != "5.00" {
		t.Errorf("the budget is %q", got)
	}
}

func TestABudgetGoesWithItsPlace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-4")
	b := newBench(t)
	b.budgets()
	b.set("", "1")
	b.set(channel, "2")
	b.set(second, "3")
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	list, err := b.Changes(t.Context(), 1)
	b.must(err)
	if list[0].Action != "channel.delete" || !strings.Contains(string(list[0].Detail), `"budget": "2.00"`) {
		t.Errorf("the record of the reset does not name the budget: %s %s", list[0].Action, list[0].Detail)
	}
	b.must(b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: channel}))
	left, err := b.Budgets(t.Context())
	b.must(err)
	if len(left) != 2 || left[0].ChannelID != "" || left[1].ChannelID != second || b.budget(channel).USD != "" {
		t.Errorf("after a reset: %+v", left)
	}
	b.must(b.RemoveWorkspace(t.Context(), admin, team))
	b.must(b.Pair(t.Context(), admin, paired, "first-token"))
	if left, err = b.Budgets(t.Context()); err != nil || len(left) != 0 || b.budget("").USD != "" {
		t.Errorf("after a removal: %+v %v", left, err)
	}
}
