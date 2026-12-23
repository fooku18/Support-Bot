package e2e

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

func TestNothingIsLostWhileTheConnectionChanges(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-1")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	for i, change := range []func(){w.Slack.Cut, w.Slack.Refresh, w.Slack.Cut} {
		change()
		root := w.Say(channel, user, "", fmt.Sprintf("STUB_REPLY number %d", i))
		if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, fmt.Sprintf("number %d", i)) {
			t.Fatalf("answer: %s", text)
		}
		p.Until("all acknowledgements", func() bool { return w.Slack.Unacknowledged() == 0 })
	}
	if n := len(w.Model.Requests()); n != 3 {
		t.Fatalf("%d model requests for 3 messages", n)
	}
}

func aboutProgress(method string, p url.Values) bool {
	return strings.HasPrefix(method, "reactions.") || method == "chat.update" || method == "chat.delete" || strings.Contains(p.Get("metadata"), "support_agent_run_status")
}

func TestProgressNeverDelaysAnAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-10")
	for name, fault := range map[string]*fakeslack.Fault{
		"slow":    {Hold: make(chan struct{})},
		"failing": {Error: "internal_error"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := world.New(t)
			channel, user := w.Channel("alerts")
			w.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if aboutProgress(method, p) {
					return fault
				}
				return nil
			})
			w.Start()
			root := w.Say(channel, user, "", `STUB_TOOL slack_get_user {"user":"`+user+`"}`)
			if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "STUB_TOOL_RESULT") {
				t.Fatalf("answer: %s", text)
			}
		})
	}
}

func TestSignsSurviveAKill(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	status := func(root string) []fakeslack.Message {
		var out []fakeslack.Message
		for _, m := range w.Slack.Thread(channel, root) {
			if m.MetadataType() == "support_agent_run_status" {
				out = append(out, m)
			}
		}
		return out
	}
	gone := func(root string) bool {
		m, _ := w.Slack.Message(channel, root)
		all := status(root)
		return len(all) == 1 && all[0].Deleted && len(m.Reactions["hourglass_flowing_sand"]) == 0
	}
	resume := w.Model.Pause()
	root := w.Say(channel, user, "", "STUB_REPLY after the crash")
	p.Until("the status message", func() bool { return len(status(root)) == 1 })
	time.Sleep(200 * time.Millisecond)
	p.Kill()
	resume()
	p = w.Start()
	w.Await(channel, root, 1)
	p.Until("the end of the signs", func() bool { return gone(root) })

	w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.delete" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	resume = w.Model.Pause()
	root = w.Say(channel, user, "", "STUB_REPLY done")
	p.Until("the second status message", func() bool { return len(status(root)) == 1 })
	resume()
	w.Await(channel, root, 1)
	p.Until("an attempt to remove the status", func() bool { return len(w.Slack.Calls("chat.delete")) > 1 })
	p.Kill()
	w.Slack.SetFault(nil)
	p = w.Start()
	p.Until("the end of the signs of the ended run", func() bool { return gone(root) })
}
