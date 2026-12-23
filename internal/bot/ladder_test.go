package bot

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/internal/llm"
	"lumi/internal/spec"
)

func ladderModels(t *testing.T) *llm.Catalog {
	t.Helper()
	models, err := llm.Open(`[{"key":"small","route":"anthropic","model":"s","label":"Small"},{"key":"mid","route":"anthropic","model":"m","label":"Mid"},
		{"key":"big","route":"anthropic","model":"b","label":"Big"},{"key":"other","route":"anthropic","model":"o","label":"Other"}]`, "mid",
		llm.Connections{Anthropic: llm.Connection{URL: "https://model.example.com", Key: "synthetic"}}, http.DefaultClient, func(llm.Model, int, *llm.Failure, time.Duration) {})
	if err != nil {
		t.Fatal(err)
	}
	return models
}

func TestWaysToTryAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FBK-7", "FBK-18")
	models := ladderModels(t)
	const both = `{"a":["small","mid","big"],"b":["other"]}`
	for _, c := range []struct{ ladder, model, effort, want string }{
		{"", "mid", "", "Try again:mid: Think harder:mid:high"},
		{"", "mid", "low", "Try again:mid:low Think harder:mid:medium"},
		{"", "mid", "high", "Try again:mid:high Think harder:mid:xhigh"},
		{"", "mid", "xhigh", "Try again:mid:xhigh"},
		{"", "mid", "max", "Try again:mid:max"},
		{both, "small", "max", "Try again:small:max Upgrade to Mid:mid:max Try Other:other:max"},
		{both, "mid", "xhigh", "Try again:mid:xhigh Upgrade to Big:big:xhigh Try Other:other:xhigh"},
		{both, "big", "max", "Try again:big:max Try Other:other:max"},
		{both, "other", "max", "Try again:other:max Try Small:small:max"},
		{both, "gone", "max", "Try again:mid:max Upgrade to Big:big:max Try Other:other:max"},
		{`{"a":["small","big"]}`, "small", "max", "Try again:small:max Upgrade to Big:big:max"},
		{`{"a":["small","big"]}`, "mid", "max", "Try again:mid:max"},
	} {
		ladder, err := ParseLadder(c.ladder, models)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, s := range ladder.steps(models, c.model, c.effort) {
			got = append(got, s.label+":"+s.model+":"+s.effort)
		}
		if text := strings.Join(got, " "); text != c.want {
			t.Errorf("%s at %q with %s:\n%s\nwant\n%s", c.model, c.effort, c.ladder, text, c.want)
		}
	}
}

func TestAWrongLadder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FBK-16", "FBK-18")
	models := ladderModels(t)
	for raw, want := range map[string]string{
		`["small"]`:                          "must be a JSON object",
		`{"a":"small"}`:                      "must be a JSON object",
		`{"a":["small"],"b":["mid"],"c":[]}`: "has 3 families",
		`{"a":[]}`:                           `"a" names no model`,
		`{"a":["small","tiny"]}`:             `"tiny" in the family "a" names no entry of MODEL_CATALOG`,
		`{"a":["small"],"b":["small"]}`:      `names "small" twice`,
	} {
		_, err := ParseLadder(raw, models)
		if err == nil || !strings.Contains(err.Error(), "REANSWER_LADDER") || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", raw, err)
		}
	}
	ladder, err := ParseLadder(`{"a":["small","big"],"b":["other"]}`, models)
	if err != nil || len(ladder) != 2 || !slices.ContainsFunc(ladder, func(family []string) bool { return slices.Equal(family, []string{"small", "big"}) }) {
		t.Errorf("%v %v", ladder, err)
	}
}
