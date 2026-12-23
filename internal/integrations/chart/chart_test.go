package chart_test

import (
	"encoding/json"
	"strings"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/effect"
	"lumi/internal/integrations/chart"
	"lumi/internal/render"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestTheToolReturnsABlockThatIsDrawn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-14")
	r := rig.New(t)
	d := &tool.Dispatcher{Guard: r.Guard, Effects: effect.New(r.DB), Log: r.Log}
	s := r.Ask(rig.Requester, "", "draw")
	call := func(input string) tool.Result {
		t.Helper()
		result, err := d.Call(t.Context(), []tool.Tool{chart.Tool()}, "chart", tool.Request{Subject: s, Input: json.RawMessage(input)})
		r.Must(err)
		return result
	}
	result := call(`{"type":"area","title":" Errors <5xx> ","categories":["Mon ","Tue"],"series":[{"name":"API","values":[1,2.5]}],"y_label":"Count"}`)
	shown := render.Show("Look:\n" + result.Text + "\nThat is all.")[0]
	if result.Error || len(shown.Blocks) != 3 || shown.Text != "Look:\n\n[Chart: Errors <5xx>]\n\nThat is all." {
		t.Fatalf("%+v becomes %q with %d blocks", result, shown.Text, len(shown.Blocks))
	}
	for input, want := range map[string]string{
		`{"type":"line","title":"T","categories":["a","b"],"series":[{"name":"s","values":[1]}]}`:                                      "one number per category",
		`{"type":"pie","title":"T","categories":["a"],"series":[{"name":"s","values":[0]}]}`:                                           "one series of positive values",
		`{"type":"line","title":"` + strings.Repeat("x", 51) + `","categories":["a"],"series":[{"name":"s","values":[1]}]}`:            "between 1 and 50 characters",
		`{"type":"radar","title":"T","categories":["a"],"series":[{"name":"s","values":[1]}]}`:                                         "must be one of: line, bar, area, pie",
		`{"type":"line","title":"T","categories":["a"],"series":[{"name":"s","values":[1]},{"name":"s ","values":[1]}],"x_label":"x"}`: "different names",
	} {
		if result := call(input); !result.Error || !strings.Contains(result.Text, want) {
			t.Errorf("%s: %+v, want %q", input, result, want)
		}
	}
}
