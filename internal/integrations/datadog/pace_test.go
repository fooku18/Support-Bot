package datadog

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakemcp"
	"lumi/internal/spec"
)

type inMemory struct{ http.Handler }

func (m inMemory) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	m.ServeHTTP(w, r)
	return w.Result(), nil
}

func TestTheIndexesAreReadOnceAnHour(t *testing.T) {
	spec.Covers(t, "DDG-18")
	synctest.Test(t, func(t *testing.T) {
		fake := fakemcp.New("synthetic-token", fakemcp.Tool{Name: listIndexes, InputSchema: json.RawMessage(`{"type":"object"}`)})
		s := connect(&http.Client{Transport: inMemory{fake}}, options{Site: "datadoghq.eu"}, "synthetic-token")
		reads, err := s.known(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		look := func(after time.Duration, calls, found int) {
			t.Helper()
			time.Sleep(after)
			if got := s.indexes(t.Context(), reads); len(got) != found || len(fake.Calls()) != calls {
				t.Errorf("after %s: %d indexes, %d calls", after, len(got), len(fake.Calls()))
			}
		}
		fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Failed("no") }
		look(0, 1, 0)
		look(9*time.Minute, 1, 0)
		fake.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Text(`[{"name":"main","num_retention_days":7}]`) }
		look(time.Minute, 2, 1)
		look(59*time.Minute, 2, 1)
		look(time.Minute, 3, 1)
	})
}
