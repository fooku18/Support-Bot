package house_test

import (
	"fmt"
	"testing"

	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

func TestARestartLosesNoEvent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-2", "RUN-3")
	h := house.New(t)
	var roots []string
	for i := range 25 {
		roots = append(roots, h.Mention(rig.Requester, "", fmt.Sprint("STUB_REPLY answer ", i, ".")))
		h.Stop()
		h.Start()
	}
	for i, root := range roots {
		h.Posted(root, fmt.Sprint("answer ", i, "."))
	}
	h.Idle()
	for i, root := range roots {
		if n := h.Count("select count(*) from runs where source_ts = $1", root); n != 1 || len(h.Own(root)) != 1 {
			t.Errorf("request %d: %d runs, %d posts", i, n, len(h.Own(root)))
		}
	}
}
