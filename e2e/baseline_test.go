package e2e

import (
	"os"
	"strings"
	"testing"
	"time"

	"lumi/e2e/baseline"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/mitm"
	"lumi/e2e/parity"
)

func TestBaseline(t *testing.T) {
	src := os.Getenv("E2E_BASELINE")
	if src == "" {
		t.Skip("set E2E_BASELINE to a checkout of the TypeScript version")
	}
	slack, model := fakeslack.New(), fakemodel.New(1)
	model.Judge(parity.Judge)
	proxy, err := mitm.Start("0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	proxy.Handle("slack.com", slack.API())
	proxy.Handle("files.slack.com", slack.Files())
	proxy.Handle("wss-primary.slack.com", slack.Socket())
	proxy.Handle("hooks.slack.com", slack.Hooks())
	proxy.Handle("api.anthropic.com", model.Handler())
	stack := baseline.Start(t, proxy.Port(), proxy.CA(), fakemodel.Key, src)
	if err := stack.Pair(); err != nil {
		t.Fatalf("%v\nrefused by the proxy: %v\n%s", err, proxy.Refused(), stack.Logs())
	}
	for _, err := range []error{stack.Trust(parity.Alerts), stack.CrossPost(true), stack.Connect("slack", "Slack", map[string]any{}, nil)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(60 * time.Second)
	for !slack.Connected() {
		if time.Now().After(deadline) {
			t.Fatalf("the adapter did not connect; refused by the proxy: %v\n%s", proxy.Refused(), stack.Logs())
		}
		time.Sleep(200 * time.Millisecond)
	}
	stage := &parity.Stage{
		Slack: slack, Model: model, Admin: stack, Due: stack.Due, Deliver: stack.Deliver, Silence: 4 * time.Second, Patience: 100 * time.Second,
		TurnOn: func(channel, _ string) error { return stack.Enable(channel, true) },
	}
	t.Run("conversations", func(t *testing.T) {
		for _, name := range parity.Names() {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				if diff := parity.Differs(parity.Baseline(parity.Record(t, name)), parity.Decided(stage.Perform(t, name))); diff != "" {
					t.Errorf("not as recorded (- recorded, + now):\n%s", diff)
				}
			})
		}
	})
	t.Log("refused by the proxy: " + strings.Join(proxy.Refused(), " "))
}
