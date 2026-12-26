package trigger_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func budget(h *house.House, channel, usd string) {
	h.T.Helper()
	_, err := h.Settings.SetBudget(context.Background(), rig.Actor, fakeslack.TeamID, channel, usd, nil)
	h.Must(err)
}

func started(h *house.House) int { return h.Count("select count(*) from runs where kind <> 'mention'") }

func TestAUsedUpBudgetSkipsWhatNobodyWaitsFor(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "BUD-7", "BUD-16")
	h := house.New(t)
	once := plan(h, "", in(h, 2*time.Minute, "STUB_REPLY once"))
	again := plan(h, "", wish{"cron": "0 * * * *", "timezone": "UTC", "instruction": "STUB_REPLY again"})
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	hook := hooked(h, "Deploys", "Say what was deployed.")
	h.Idle()
	conversations, replies := h.Count("select count(*) from conversations"), len(posts(h))

	for _, scope := range []string{rig.Channel, ""} {
		budget(h, scope, "0")
		toNextHour(h)
		h.Due()
		taken(h, "a delivery without budget").of(deliver(h, "POST", hook.Path(), `{"version":"1"}`))
		h.Due()
		h.Idle()
		if n := started(h); n != 0 {
			t.Fatalf("%d runs start with the budget of %q used up", n, scope)
		}
		budget(h, scope, "")
	}
	if pending(h) != 1 {
		t.Errorf("%d follow-ups wait; want the repeated one", pending(h))
	}
	if n := h.Count("select count(*) from conversations"); n != conversations {
		t.Errorf("%d conversations, there were %d", n, conversations)
	}
	if n := len(posts(h)); n != replies {
		t.Errorf("%d posts in the channel, there were %d", n, replies)
	}
	for _, root := range []string{once, again} {
		for _, m := range h.Own(root) {
			if strings.Contains(m.Plain(), "budget") {
				t.Errorf("a thread is told: %s", m.Plain())
			}
		}
	}

	h.Due()
	h.Idle()
	if n := started(h); n != 0 {
		t.Fatalf("%d runs that were refused start later", n)
	}
	toNextHour(h)
	h.Due()
	h.Posted(again, "again")
	h.InChannel("⏰ Schedule *Alerts*")
	taken(h, "a delivery with budget").of(deliver(h, "POST", hook.Path(), `{"version":"2"}`))
	h.Due()
	rig.Eventually(t, "the runs", func() bool { return started(h) == 3 })
}
