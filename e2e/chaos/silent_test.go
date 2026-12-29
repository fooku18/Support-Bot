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

func wired(t *testing.T) (*world.World, *wire) {
	t.Helper()
	w := world.New(t)
	address, err := url.Parse(w.Env["DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	wire := newWire(t, address.Host, func([]byte) blow { return pass })
	address.Host = wire.address()
	w.Env["DATABASE_URL"] = address.String()
	return w, wire
}

func TestAnEndWithoutTheDatabaseIsNoDeath(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-30")
	w, wire := wired(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	resume := w.Model.Pause()
	defer resume()
	root := w.Say(channel, user, "", "STUB_REPLY finished")
	p.Until("the model request", func() bool { return w.Asked("STUB_REPLY finished") })
	wire.leave(true)
	p.Until("the end of the work", func() bool { return strings.Contains(p.Log(), "stopping after the current writes") })
	time.Sleep(2 * time.Second)
	wire.leave(false)
	for from := time.Now(); p.Running(); time.Sleep(100 * time.Millisecond) {
		if time.Since(from) > patience.For(30*time.Second) {
			t.Fatal("the process does not end")
		}
	}
	next := w.Start()
	var crashes int
	if err := w.DB.QueryRow(t.Context(), "select crashes from runs").Scan(&crashes); err != nil || crashes != 0 {
		t.Errorf("the end counts as %d deaths (%v)", crashes, err)
	}
	resume()
	if strings.Contains(next.Log(), "ended without a stop") {
		t.Error("the next process takes the end for a death")
	}
	if n := len(w.Await(channel, root, 1)); n != 1 {
		t.Errorf("%d answers", n)
	}
}

func TestASilentDatabaseEndsTheProcess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-21")
	w, wire := wired(t)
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
	from := time.Now()
	t.Logf("the database is silent since %s", from.UTC().Format(time.RFC3339Nano))
	for ; p.Running(); time.Sleep(100 * time.Millisecond) {
		if time.Since(from) > 30*time.Second {
			p.Kill()
			t.Fatal("the process does not end")
		}
	}
	t.Logf("the process ended after %s", time.Since(from))
	wire.release()
	w.Start()
	if n := len(w.Await(channel, root, 1)); n != 1 {
		t.Fatalf("%d answers", n)
	}
}
