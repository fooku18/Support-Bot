package chaos

import (
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

func TestASilentDatabaseEndsTheProcess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-21")
	w := world.New(t)
	address, err := url.Parse(w.Env["DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	wire := newWire(t, address.Host, func([]byte) blow { return pass })
	address.Host = wire.address()
	w.Env["DATABASE_URL"] = address.String()
	channel, user := w.Channel("alerts")
	p := w.Start()
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY heard"), 1)
	var once sync.Once
	posted := make(chan struct{})
	w.Slack.SetFault(func(method string, form url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.Contains(form.Encode(), "finished") {
			once.Do(func() {
				wire.freeze()
				close(posted)
			})
		}
		return nil
	})
	root := w.Say(channel, user, "", "STUB_REPLY finished")
	defer wire.release()
	select {
	case <-posted:
	case <-time.After(patience.For(20 * time.Second)):
		t.Fatal("no answer was posted")
	}
	for from := time.Now(); p.Running(); time.Sleep(100 * time.Millisecond) {
		if time.Since(from) > 30*time.Second {
			p.Kill()
			t.Fatal("the process does not end")
		}
	}
	wire.release()
	w.Start()
	if n := len(w.Await(channel, root, 1)); n != 1 {
		t.Fatalf("%d answers", n)
	}
}
