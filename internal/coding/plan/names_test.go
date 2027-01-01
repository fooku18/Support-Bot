package plan_test

import (
	"testing"

	"lumi/internal/coding/plan"
	"lumi/internal/spec"
)

func TestWhatNamesAProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-43")
	for text, want := range map[string]bool{
		"fix the price in group/app": true, "Fix it in GROUP/App.": true, "`group/app`: round it": true, "(group/app)": true, "group/app.git": true, "don't touch group/app": true, "group/app, please": true, "in *group/app*": true,
		"<https://gitlab.example.com/group/app>":                               true,
		"<https://gitlab.example.com/group/app/-/merge_requests/7|this one>":   true,
		"see https://gitlab.example.com/Group/App/-/blob/main/a.go":            true,
		"<https://gitlab.example.com/group/app.git>":                           true,
		"git@gitlab.example.com:group/app.git":                                 true,
		"<mailto:git@gitlab.example.com|git@gitlab.example.com>:group/app.git": true,
		"ssh://git@gitlab.example.com:2222/group/app.git":                      true,
		"group/app-ui":         false,
		"group/app/ui":         false,
		"group/apps":           false,
		"my-group/app":         false,
		"other/group/app":      false,
		"group/app.ui":         false,
		"app":                  false,
		"the app of the group": false,
		"<https://gitlab.example.com/group/app-ui>":                      false,
		"<https://gitlab.example.com/other/group/app>":                   false,
		"<https://example.org/group/app>":                                false,
		"<https://gitlab.example.com.example.org/group/app>":             false,
		"<https://example.org/?to=https://gitlab.example.com/group/app>": false,
		"<https://example.org/|group/app>":                               false,
		"<https://example.org/|https://gitlab.example.com/group/app>":    false,
		"<https://gitlab.example.com@example.org/group/app>":             false,
		"<https://gitlab.example.com/group/app/../other>":                false,
		"git@example.org:group/app.git":                                  false,
		"<#C0E2EC0001|group/app>":                                        false,
		"<!subteam^S0E2E00001|group/app>":                                false,
		"<@U0E2EP0001|group/app>":                                        false,
		"> group/app\nwhat does this mean?":                              false,
		"  > group/app":                                                  false,
		"look:\n>>> the error\nis in group/app":                          false,
		"> the error\ngroup/app":                                         true,
		"":                                                               false,
	} {
		if got := plan.Typed(text).Names("gitlab.example.com", "group/app"); got != want {
			t.Errorf("%q names the project: %v", text, got)
		}
	}
	if plan.Typed("anything").Names("gitlab.example.com", "") {
		t.Error("a project without a path is named")
	}
}

func TestWhatNamesAProjectByItsLastPart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-44")
	for project, want := range map[string]bool{"group/web-shop": true, "group/web_shop": true, "group/shop.js": true, "group/shop": false, "": false} {
		if name, ok := plan.Alone(project); ok != want {
			t.Errorf("%q alone names %q: %v", name, project, ok)
		}
	}
	for text, want := range map[string]bool{
		"fix web-shop": true, "the Web-Shop.": true, "`web-shop`": true, "web-shop: round it": true,
		"web-shop-ui": false, "my-web-shop": false, "web-shops": false, "other/web-shop": false, "web-shop/ui": false, "the web shop": false,
		"> web-shop": false, "<https://example.org/|web-shop>": false, "<https://example.org/web-shop>": false,
	} {
		if got := plan.Typed(text).Has("web-shop"); got != want {
			t.Errorf("%q names the project: %v", text, got)
		}
	}
}
