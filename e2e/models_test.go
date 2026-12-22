package e2e

import (
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestOneThreadOnFourRoutes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-2", "MDL-3", "MDL-5", "MDL-18")
	w := world.New(t)
	w.Env["MODEL_CATALOG"] = `[{"key":"claude","route":"anthropic","model":"claude-opus-5-6"},{"key":"gpt","route":"openai","model":"gpt-6.2-sol"},
		{"key":"vertex","route":"vertex-claude","model":"claude-sonnet-5-6"},{"key":"gemini","route":"vertex-gemini","model":"gemini-3.8-flash"}]`
	w.Env["MODEL_DEFAULT_KEY"], w.Env["NATIVE_OPENAI_API_KEY"] = "claude", fakemodel.Key
	w.Env["NATIVE_VERTEX_CREDENTIALS"], w.Env["NATIVE_VERTEX_PROJECT"], w.Env["NATIVE_VERTEX_LOCATION"] = w.Model.Account(), "example-project", "global"
	channel, user := w.Channel("alerts")
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		last := r.Blocks(len(r.Messages) - 1)
		if last[len(last)-1].Type == "tool_result" {
			return fakemodel.Text("read by " + r.Model)
		}
		return fakemodel.Tool("slack_get_user", map[string]string{"user": user, "odd": "nul \x00 <b> & \u2028"})
	})
	w.Start()
	root, before := "", ""
	keys := []string{"claude", "gpt", "vertex", "gemini", "claude", "gemini", "vertex", "gpt"}
	for i, key := range keys {
		if err := w.Settings.SaveChannel(t.Context(), settings.Channel{TeamID: fakeslack.TeamID, ChannelID: channel, Name: "alerts", Enabled: true, Model: key, Effort: "high"}); err != nil {
			t.Fatal(err)
		}
		ts := w.Say(channel, user, root, "question for "+key)
		if root == "" {
			root = ts
		}
		text := w.Await(channel, root, i+1)[i].Plain()
		requests := w.Model.Requests()
		last := requests[len(requests)-1]
		if len(requests) != 2*(i+1) || !strings.Contains(text, "read by "+last.Model) {
			t.Fatalf("%s: %d requests, answer %s", key, len(requests), text)
		}
		if before != "" && !strings.Contains(last.AllText(), before) {
			t.Fatalf("%s does not see what was answered before", key)
		}
		before = "read by " + last.Model
	}
	var count, routes, priced, runs int
	if err := w.DB.QueryRow(t.Context(), "select count(*), count(distinct route), count(usd), count(distinct run_id) from model_requests where outcome = 'completed' and purpose = 'run' and user_id = $1 and effort = 'high' and output_tokens > 0", user).Scan(&count, &routes, &priced, &runs); err != nil {
		t.Fatal(err)
	}
	if count != 16 || routes != 4 || priced != 16 || runs != 8 {
		t.Fatalf("%d rows over %d routes, %d with a price, for %d runs", count, routes, priced, runs)
	}
}
