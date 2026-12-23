package e2e

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lumi/e2e/baseline"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/mitm"
	"lumi/e2e/parity"
	"lumi/e2e/scenario"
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
	scenarios := scenario.Load(t, "scenarios")
	users := map[string]string{}
	channels := map[string]string{}
	n := 0
	for name := range scenarios {
		n++
		user, channel := fmt.Sprintf("U0E2EP%04d", n), fmt.Sprintf("C0E2EC%04d", n)
		slack.AddUser(fakeslack.User{ID: user, Name: "person " + name})
		slack.AddChannel(fakeslack.Channel{ID: channel, Name: name, Members: []string{fakeslack.BotUser, user}})
		users[name], channels[name] = user, channel
	}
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
	runner := &scenario.Runner{Slack: slack, Admin: stack, Settle: 1, Wait: 75 * time.Second}
	record := os.Getenv("E2E_RECORD")
	t.Run("scenarios", func(t *testing.T) {
		for name, s := range scenarios {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				if err := stack.Enable(channels[name], true); err != nil {
					t.Fatal(err)
				}
				runner.Run(t, channels[name], users[name], s)
				if record != "" {
					keep(t, record, name, slack.Channel(channels[name]))
				}
			})
		}
	})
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
	if record != "" {
		var all []json.RawMessage
		for _, r := range model.Requests() {
			all = append(all, r.Raw)
		}
		keep(t, record, "requests", all)
	}
	t.Log("refused by the proxy: " + strings.Join(proxy.Refused(), " "))
}

func keep(t *testing.T, dir, name string, what any) {
	t.Helper()
	data, err := json.MarshalIndent(what, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name+".json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
}
