package e2e

import (
	"testing"

	"lumi/internal/spec"
)

func TestRuns(t *testing.T) { spec.Covers(t, "SUM-1") }
