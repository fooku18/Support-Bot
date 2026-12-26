package spec

import "testing"

func Covers(t testing.TB, ids ...string) {
	t.Helper()
	if len(ids) == 0 {
		t.Fatal("spec.Covers needs the ID of a requirement, for example RUN-1")
	}
}
