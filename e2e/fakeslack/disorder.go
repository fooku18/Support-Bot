package fakeslack

import (
	"fmt"
	"slices"
	"time"
)

func (s *Slack) Disorder(after func(kind string) []time.Duration) {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	s.sockets.disorder = after
}

func (h *socketHub) scatter(e *envelope) {
	for i, after := range h.disorder(e.kind) {
		one := e
		if i > 0 {
			h.sequence++
			one = &envelope{id: fmt.Sprintf("env-%06d", h.sequence), kind: e.kind, payload: e.payload}
			h.envelopes = append(h.envelopes, one)
		}
		time.AfterFunc(after, func() { h.deliver(one) })
	}
}

func (s *Slack) Repeat(last int) {
	s.sockets.mu.Lock()
	var again []*envelope
	for _, e := range slices.Backward(s.sockets.envelopes) {
		if e.kind == "events_api" && len(again) < last {
			e.acked = false
			e.retries++
			again = append(again, e)
		}
	}
	s.sockets.mu.Unlock()
	for _, e := range slices.Backward(again) {
		s.sockets.deliver(e)
	}
}

func (s *Slack) Unheard() int {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	n := 0
	for _, e := range s.sockets.envelopes {
		if e.kind == "events_api" && !e.acked {
			n++
		}
	}
	return n
}

func (s *Slack) Acknowledged(trigger string) bool {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	for _, e := range s.sockets.envelopes {
		if e.payload["trigger_id"] == trigger {
			return e.acked
		}
	}
	return false
}
