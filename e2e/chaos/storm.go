package chaos

import (
	"bytes"
	"context"
	"fmt"
	"math/rand/v2"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
)

type Plan struct {
	Seed     uint64
	Lives    int
	Storm    time.Duration
	Calm     time.Duration
	Coding   bool
	Comments bool
	Kills    bool
}

type strike struct {
	site   string
	detail string
	after  bool
	do     func()
}

func (s *strike) String() string { return fmt.Sprintf("%s %s after=%v", s.site, s.detail, s.after) }

type coder interface {
	live(ctx, storm context.Context, l *life)
	model(r fakemodel.Request) *fakemodel.Reply
	unanswered(ctx context.Context) int
	judge(v *verdict)
}

var openWorkshop func(ctx context.Context, s *Storm) coder

type Storm struct {
	Plan
	w        *world.World
	dice     *Dice
	wire     *wire
	mu       sync.Mutex
	reviving sync.Mutex
	now      *world.Process
	ends     []string
	excused  time.Time
	armed    atomic.Pointer[strike]
	rough    atomic.Int64
	ledger   ledger
	channels []string
	far      []string
	began    time.Time
	shop     coder
}

const (
	breeze = 60
	squall = 600
)

func (s *Storm) note(format string, args ...any) {
	s.ledger.note("weather", format, args...)
}

func (s *Storm) strikes(site, detail string) (hit, after bool) {
	one := s.armed.Load()
	if one == nil || one.site != site || one.detail != "" && one.detail != detail || !s.armed.CompareAndSwap(one, nil) {
		return false, false
	}
	one.do()
	return true, one.after
}

var effects = regexp.MustCompile(`(answer|answer-file|question|notice|reply|fork|tool|cross-post):[0-9a-z]`)

func (s *Storm) onWire(chunk []byte) blow {
	detail := "query"
	if bytes.Contains(chunk, []byte("commit\x00")) {
		detail = "commit"
	} else if effects.Match(chunk) {
		detail = "effect"
	}
	hit, late := s.strikes("database", detail)
	switch {
	case !hit:
		return pass
	case late:
		return after
	}
	return before
}

func pausing(d time.Duration) <-chan struct{} {
	done := make(chan struct{})
	time.AfterFunc(d, func() { close(done) })
	return done
}

func (s *Storm) onSlack(method string, _ url.Values) *fakeslack.Fault {
	if hit, late := s.strikes("slack", method); hit {
		return &fakeslack.Fault{AfterEffect: late}
	}
	rough := int(s.rough.Load())
	if rough == 0 {
		return nil
	}
	roll := s.dice.Roll("slack " + method)
	if method == "apps.connections.open" {
		rough = min(rough, breeze)
	}
	if roll.IntN(1000) >= rough {
		if roll.IntN(3) == 0 {
			return &fakeslack.Fault{Hold: pausing(time.Duration(roll.IntN(300)) * time.Millisecond)}
		}
		return nil
	}
	switch roll.IntN(9) {
	case 0, 1:
		return &fakeslack.Fault{RetryAfter: 1}
	case 2:
		return &fakeslack.Fault{Status: 503}
	case 3:
		return &fakeslack.Fault{Status: 503, AfterEffect: true}
	case 4:
		return &fakeslack.Fault{}
	case 5:
		return &fakeslack.Fault{AfterEffect: true}
	case 6:
		return &fakeslack.Fault{Error: "internal_error"}
	case 7:
		return &fakeslack.Fault{Error: "fatal_error", AfterEffect: true}
	}
	return &fakeslack.Fault{Hold: pausing(time.Second), Status: 504, AfterEffect: true}
}

const unfinished = "half of an answer nobody may see"

func (s *Storm) onModel(purpose string) *fakemodel.Reply {
	if hit, _ := s.strikes("model", ""); hit {
		return fakemodel.Text(unfinished)
	}
	rough := int(s.rough.Load())
	if rough == 0 {
		return nil
	}
	roll := s.dice.Roll("model " + purpose)
	if roll.IntN(1000) >= 2*min(rough, 250) {
		return nil
	}
	switch roll.IntN(12) {
	case 0, 1:
		return &fakemodel.Reply{Status: 529}
	case 2, 3:
		return &fakemodel.Reply{Status: 429, RetryAfter: 1}
	case 4:
		return &fakemodel.Reply{Status: 500}
	case 5:
		return &fakemodel.Reply{Status: 403}
	case 6:
		return &fakemodel.Reply{StopReason: "end_turn"}
	}
	broken := fakemodel.Text(unfinished)
	broken.Cut, broken.Hold = true, time.Duration(roll.IntN(500))*time.Millisecond
	return broken
}

func (s *Storm) scatter(kind string) []time.Duration {
	roll := s.dice.Roll("events " + kind)
	soon := func() time.Duration { return time.Duration(roll.IntN(400)) * time.Millisecond }
	out := []time.Duration{0}
	if s.rough.Load() == 0 {
		return out
	}
	if roll.IntN(4) == 0 {
		out[0] = soon()
	}
	for kind == "events_api" && roll.IntN(6) == 0 {
		out = append(out, soon())
	}
	return out
}

func (s *Storm) process() *world.Process {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *Storm) launch() {
	p := s.w.Launch()
	s.mu.Lock()
	s.now = p
	s.mu.Unlock()
}

func (s *Storm) excuse(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if until := time.Now().Add(d); until.After(s.excused) {
		s.excused = until
	}
}

func (s *Storm) revive() {
	s.reviving.Lock()
	defer s.reviving.Unlock()
	p := s.process()
	if p.Running() {
		return
	}
	s.mu.Lock()
	if time.Now().After(s.excused) {
		s.ends = append(s.ends, p.Log())
	}
	s.mu.Unlock()
	s.note("the process ended by itself")
	s.launch()
}

func (s *Storm) await(ctx context.Context, d time.Duration, ok func() bool) bool {
	for deadline := time.Now().Add(d); time.Now().Before(deadline) && ctx.Err() == nil; time.Sleep(10 * time.Millisecond) {
		if ok() {
			return true
		}
	}
	return ok()
}

func (s *Storm) hit(ctx context.Context, one *strike, d time.Duration) bool {
	s.armed.Store(one)
	if s.await(ctx, d, func() bool { return s.armed.Load() != one }) {
		return true
	}
	return !s.armed.CompareAndSwap(one, nil)
}

var posts = []string{"chat.postMessage", "chat.postMessage", "chat.postMessage", "files.completeUploadExternal", "chat.update", "chat.delete", "reactions.add", "reactions.remove", "chat.postEphemeral", "conversations.replies", "views.open", ""}

var moments = []string{"docker false", "push false", "push true", "POST false", "POST true"}

func (s *Storm) aim(roll *rand.Rand, do func()) *strike {
	one := &strike{after: roll.IntN(2) == 0, do: do}
	if s.shop != nil && roll.IntN(3) == 0 {
		one.site, one.detail = "gitlab", moments[roll.IntN(len(moments))]
		return one
	}
	switch roll.IntN(5) {
	case 0, 1:
		one.site, one.detail = "slack", posts[roll.IntN(len(posts))]
	case 2:
		one.site = "model"
	default:
		one.site, one.detail = "database", []string{"commit", "commit", "effect", ""}[roll.IntN(4)]
	}
	return one
}

func (s *Storm) kill() {
	s.excuse(time.Second)
	s.process().Kill()
}

func (s *Storm) weather(ctx context.Context) {
	roll := s.dice.Roll("weather")
	some := func(least, most time.Duration) time.Duration {
		return least + time.Duration(roll.Int64N(int64(most-least)))
	}
	rest := func(d time.Duration) { s.await(ctx, d, func() bool { return false }) }
	for ctx.Err() == nil {
		rest(some(100*time.Millisecond, 2500*time.Millisecond))
		s.revive()
		what := roll.IntN(21)
		if !s.Kills && what < 11 {
			what = 11 + what%10
		}
		switch what {
		case 0, 1:
			s.note("killed")
			s.kill()
			rest(some(0, time.Second))
			s.launch()
		case 2, 3, 4, 5, 6, 7:
			one := s.aim(roll, s.kill)
			struck := s.hit(ctx, one, 3*time.Second)
			s.note("killed at %v: %v", one, struck)
			if struck {
				rest(some(0, time.Second))
				s.launch()
			}
		case 8:
			s.note("stopped")
			s.excuse(time.Second)
			s.process().Stop()
			s.launch()
		case 9, 10:
			old := s.process()
			s.launch()
			rest(some(0, 2*time.Second))
			s.note("replaced by a new process")
			if roll.IntN(2) == 0 {
				old.Stop()
			} else {
				old.Kill()
			}
		case 11, 12, 13:
			one := s.aim(roll, func() {})
			one.site, one.detail = "database", []string{"commit", "commit", "effect", ""}[roll.IntN(4)]
			s.excuse(20 * time.Second)
			s.note("one connection to the database lost at %v: %v", one, s.hit(ctx, one, 3*time.Second))
		case 14:
			d := some(200*time.Millisecond, 4*time.Second)
			if roll.IntN(3) == 0 {
				d = some(4*time.Second, 9*time.Second)
			}
			s.note("the database is gone for %s", d)
			s.excuse(d + 25*time.Second)
			s.wire.leave(true)
			for end := time.Now().Add(d); time.Now().Before(end) && ctx.Err() == nil; rest(500 * time.Millisecond) {
				s.revive()
			}
			s.wire.leave(false)
			s.excuse(25 * time.Second)
		case 15:
			d := some(200*time.Millisecond, 5*time.Second)
			s.note("the database does not answer for %s", d)
			s.excuse(d + 25*time.Second)
			s.wire.freeze()
			rest(d)
			s.wire.release()
		case 16:
			s.note("slack closes the connection")
			s.w.Slack.Cut()
		case 17:
			s.note("slack asks for a new connection")
			s.w.Slack.Refresh()
		case 18:
			d := some(500*time.Millisecond, 5*time.Second)
			s.note("slack is unwell for %s", d)
			s.rough.Store(squall)
			rest(d)
			s.rough.Store(breeze)
		case 19:
			s.note("slack sends the last events again")
			s.w.Slack.Repeat(100)
		case 20:
			d := some(2*time.Second, 8*time.Second)
			s.note("slack takes five calls of a kind in ten seconds, for %s", d)
			s.w.Slack.Limit(fakeslack.Limit{Calls: 5, Per: 10 * time.Second, Least: 2 * time.Second, Now: time.Now})
			rest(d)
			s.w.Slack.Limit(fakeslack.Limit{})
		}
	}
	s.armed.Store(nil)
	s.wire.release()
	s.wire.leave(false)
}

func (s *Storm) calm() {
	s.note("calm")
	s.rough.Store(0)
	s.excuse(25 * time.Second)
	s.revive()
}

func (s *Storm) log() string {
	return strings.Join(s.ledger.lines(), "\n")
}
