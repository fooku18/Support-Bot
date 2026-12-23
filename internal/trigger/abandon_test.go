package trigger_test

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/spec"
	"lumi/internal/trigger"
)

func TestARestoredCopySkipsWhatIsDue(t *testing.T) {
	spec.Covers(t, "OPS-17")
	h := house.New(t)
	scheduled(h, "Alerts", "List the open alerts.", "0 * * * *")
	root := plan(h, "", in(h, time.Hour, "look soon"))
	plan(h, root, in(h, 20*time.Hour, "look tomorrow"))
	h.Idle()
	h.Clock.Advance(time.Hour + time.Minute)
	h.Must(h.DB.Tx(t.Context(), func(tx pgx.Tx) error { return trigger.Abandon(t.Context(), tx, h.Clock.Now()) }))
	h.Due()
	if begun(h) != 0 || runs(h) != 0 || pending(h) != 1 {
		t.Errorf("%d schedules and %d follow-ups ran, %d follow-ups are left", begun(h), runs(h), pending(h))
	}
	if next := schedules(h)[0].NextRun; next == nil || !next.After(h.Clock.Now()) {
		t.Errorf("the schedule goes on at %v", next)
	}
	h.Clock.Advance(20 * time.Hour)
	h.Due()
	if begun(h) != 1 || runs(h) != 1 {
		t.Errorf("later %d schedules and %d follow-ups ran", begun(h), runs(h))
	}
}
