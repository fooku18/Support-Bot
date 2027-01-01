package follow

import (
	"testing"

	"lumi/internal/spec"
)

func TestANameKeepsItsUnderscores(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WCH-30", "WCH-45")
	for name, want := range map[string]string{
		"group/app_one!1":      "group/app_one!1",
		"group/app__one!1":     "group/app__one!1",
		"group/a___b__c!1":     "group/a___b__c!1",
		"_no_ formatting":      "no formatting",
		"__no__ formatting":    "no formatting",
		"no __formatting__ at": "no formatting at",
	} {
		if got := slack(plain(name)); got != want {
			t.Errorf("%s is shown as %s, want %s", name, got, want)
		}
		const url = "https://gitlab.example.com/group/app/-/merge_requests/1"
		if got := slack(link(name, url)); got != "<"+url+"|"+want+">" {
			t.Errorf("the link of %s is %s", name, got)
		}
	}
}
