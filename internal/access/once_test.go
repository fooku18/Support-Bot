package access_test

import (
	"net/url"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/spec"
)

func TestAPostIsNotRepeatedInAThreadTooLongToSearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-11")
	r := rig.New(t)
	s := r.Ask(rig.Requester, "", "go")
	for range 20 * 200 {
		r.Slack.Send(fakeslack.Draft{User: rig.Colleague, Channel: rig.Channel, Thread: s.Thread, Text: "more"})
	}
	r.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" {
			return &fakeslack.Fault{Status: 503, AfterEffect: true}
		}
		return nil
	})
	answer := access.Post{Subject: s, Key: "answer:1", Event: "lumi_answer", After: s.Source, Forms: []access.Message{{Text: "the answer"}}}
	for range 3 {
		if _, err := r.Guard.PostOnce(t.Context(), answer); !access.MayStand(err) {
			t.Fatalf("the post ends with %v", err)
		}
		r.Clock.Advance(2 * time.Minute)
	}
	if n := len(r.Own(s.Thread)); n != 1 {
		t.Fatalf("%d answers in the thread", n)
	}
}
