package e2e

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"lumi/e2e/fakemcp"
	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/cloudflare"
	"lumi/internal/integrations/datadog"
	"lumi/internal/settings"
)

func TestAQuestionIsAnsweredFromDatadogAndCloudflare(t *testing.T) {
	t.Parallel()
	const datadogToken, cloudflareToken = "synthetic-datadog-token", "synthetic-cloudflare-token"
	zone := strings.Repeat("a", 32)
	w := world.New(t)
	logs := fakemcp.New(datadogToken, fakemcp.Tool{Name: "search_datadog_logs", Description: "Search logs.", InputSchema: json.RawMessage(`{"type":"object"}`)})
	logs.Stream = true
	logs.Answer = func(fakemcp.Call) fakemcp.Answer { return fakemcp.Text("7 errors, sent with " + datadogToken) }
	w.Proxy.Handle("mcp.datadoghq.eu", logs)
	w.Proxy.Handle("api.cloudflare.com", http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+cloudflareToken || r.URL.Path != "/client/v4/zones" {
			out.WriteHeader(http.StatusForbidden)
			return
		}
		io.WriteString(out, `{"success":true,"result":[{"id":"`+zone+`","name":"shop.example.com","status":"active"}]}`)
	}))
	for _, c := range []struct {
		kind  settings.Kind
		given map[string]any
		token string
	}{
		{datadog.Integration(nil).Kind, map[string]any{"site": "datadoghq.eu"}, datadogToken},
		{cloudflare.Integration(nil).Kind, nil, cloudflareToken},
	} {
		if _, err := rig.Connect(t.Context(), w.Settings, c.kind, c.kind.Title, c.given, settings.Credential{"token": c.token}); err != nil {
			t.Fatal(err)
		}
	}
	channel, user := w.Channel("alerts")
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		last := string(r.Messages[len(r.Messages)-1].Content)
		switch len(r.Messages) {
		case 1:
			return fakemodel.Tool("search_tools", map[string]string{"query": "datadog_call cloudflare_get"})
		case 3:
			return fakemodel.Tool("datadog_call", map[string]any{"tool": "search_datadog_logs", "arguments": map[string]any{"query": "status:error"}})
		case 5:
			if !strings.Contains(last, "7 errors, sent with [redacted]") {
				return fakemodel.Text("Datadog says: " + last)
			}
			return fakemodel.Tool("cloudflare_get", map[string]any{"path": "/zones"})
		}
		if !strings.Contains(last, zone) {
			return fakemodel.Text("Cloudflare says: " + last)
		}
		return fakemodel.Text("Seven errors, one zone.")
	})
	w.Start()
	root := w.Say(channel, user, "", "how many errors in the shop?")
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "Seven errors, one zone.") {
		t.Fatalf("answer: %s", text)
	}
}
