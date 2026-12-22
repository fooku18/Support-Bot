package e2e

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"lumi/e2e/world"
	"lumi/internal/spec"
)

func TestTheProxyOfTheSandboxesAsAProgram(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-1", "EGR-6", "EGR-17", "EGR-18")
	own, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	site := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "from the internal host") }))
	site.Listener.Close()
	site.Listener = l
	site.Start()
	defer site.Close()
	port := l.Addr().(*net.TCPAddr).Port
	inside := fmt.Sprintf("%s:%d", own, port)

	p := world.Egress(t, map[string]string{"EGRESS_HOSTS": "registry.example.com", "EGRESS_INTERNAL_HOSTS": fmt.Sprintf("%s localhost:%d", inside, port), "DATABASE_URL": "not needed"})
	p.Until("the proxy", func() bool { status, err := p.Get("/livez"); return err == nil && status == 200 })
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: p.Address()})}}
	defer client.CloseIdleConnections()
	get := func(address string) (int, string) {
		answer, err := client.Get(address)
		if err != nil {
			return 0, err.Error()
		}
		defer answer.Body.Close()
		body, _ := io.ReadAll(answer.Body)
		return answer.StatusCode, string(body)
	}
	if status, body := get("http://" + inside + "/"); status != 200 || body != "from the internal host" {
		t.Errorf("%d %s", status, body)
	}
	if status, body := get(fmt.Sprintf("http://localhost:%d/", port)); status != 403 || !strings.Contains(body, "an address nothing may connect to") {
		t.Errorf("%d %s", status, body)
	}
	if _, text := get("https://other.example.com/"); !strings.Contains(text, "egress denied other.example.com:443") {
		t.Error(text)
	}
	p.Until("the line of the refusal", func() bool {
		return strings.Contains(p.Log(), `"msg":"egress denied","host":"other.example.com","port":443,"sandbox":"127.0.0.1"`) && strings.Contains(p.Log(), `"advice":"add other.example.com:443 to EGRESS_HOSTS"`)
	})
	p.Stop()

	broken := world.Egress(t, map[string]string{"EGRESS_HOSTS": "https://registry.example.com", "REGISTRY_PROXY_HOST": "registry.example.com"})
	if out := broken.Ended(); !strings.Contains(out, "lumi: EGRESS_HOSTS: entry 1 ") || !strings.Contains(out, "REGISTRY_PROXY_ALLOWED_PREFIXES") {
		t.Errorf("a wrong setting ends with %q", out)
	}
}
