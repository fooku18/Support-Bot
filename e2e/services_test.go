package e2e

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/atlassian"
	"lumi/internal/integrations/opsgenie"
	"lumi/internal/integrations/optimizely"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

func TestAQuestionIsAnsweredFromThreeServices(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	answers := map[string]string{
		"/rest/api/3/serverInfo":         `{"baseUrl":"https://example.atlassian.net"}`,
		"/rest/api/3/issue/ABC-1":        `{"key":"ABC-1","fields":{"summary":"Checkout fails"}}`,
		"/v2/teams":                      `{"data":[{"id":"t1","name":"day_alpha"}]}`,
		"/v2/projects":                   `[{"id":1001,"name":"Shop","status":"active","is_flags_enabled":true}]`,
		"/v1/projects/1001/environments": `{"items":[{"key":"production"}]}`,
	}
	for _, host := range []string{"api.atlassian.com", "api.opsgenie.com", "api.optimizely.com"} {
		w.Proxy.Handle(host, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for path, answer := range answers {
				if strings.HasSuffix(r.URL.Path, path) {
					io.WriteString(w, answer)
					return
				}
			}
			io.WriteString(w, `{"data":[]}`)
		}))
	}
	for _, c := range []struct {
		kind       tool.Integration
		given      map[string]any
		credential settings.Credential
	}{
		{atlassian.Integration(nil), map[string]any{"site": "example.atlassian.net", "cloudId": "11111111-1111-4111-8111-111111111111", "email": "bot@example.com"}, settings.Credential{"jira": "jira-synthetic-token"}},
		{opsgenie.Integration(nil), nil, settings.Credential{"token": "synthetic-opsgenie-key"}},
		{optimizely.Integration(nil), nil, settings.Credential{"token": "synthetic-optimizely-token"}},
	} {
		if _, err := rig.Connect(t.Context(), w.Settings, c.kind.Kind, c.kind.Title, c.given, c.credential); err != nil {
			t.Fatal(err)
		}
	}
	channel, user := w.Channel("alerts")
	calls := []struct {
		name  string
		input any
	}{
		{"getJiraIssue", map[string]string{"issueKey": "ABC-1"}},
		{"opsgenie_routing", map[string]string{"target": "day_alpha"}},
		{"optimizely_search", map[string]string{"query": ""}},
	}
	var results []string
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if last := string(r.Messages[len(r.Messages)-1].Content); len(r.Messages) > 1 {
			results = append(results, last)
		}
		if done := len(r.Messages) / 2; done < 2*len(calls) {
			if done%2 == 0 {
				return fakemodel.Tool("search_tools", map[string]string{"query": calls[done/2].name})
			}
			return fakemodel.Tool(calls[done/2].name, calls[done/2].input)
		}
		return fakemodel.Text("All three answered.")
	})
	w.Start()
	root := w.Say(channel, user, "", "what is ABC-1 about?")
	w.Await(channel, root, 1)
	all := strings.Join(results, "\n")
	for _, want := range []string{"Checkout fails", "https://example.atlassian.net/browse/ABC-1", "team day_alpha (by team)", `projectId`} {
		if !strings.Contains(all, want) {
			t.Errorf("the model did not read %q in\n%s", want, all)
		}
	}
}
