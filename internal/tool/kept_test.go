package tool_test

import (
	"testing"

	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestARenewedCredentialIsNotPutBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-3")
	var kept tool.Kept[string]
	of := func(id string, version int, token string) string {
		return kept.For(settings.Connection{ID: id, Version: version}, func() string { return token })
	}
	of("a", 1, "old")
	of("a", 2, "renewed")
	if late := of("a", 1, "a check that began before"); late != "a check that began before" {
		t.Errorf("a late check uses %q", late)
	}
	if now, other := of("a", 2, "started again"), of("b", 1, "of its own"); now != "renewed" || other != "of its own" {
		t.Errorf("got %q and %q", now, other)
	}
}
