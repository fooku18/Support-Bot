package slackapi

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"lumi/internal/slacktransport"
)

const (
	keepPerson    = time.Hour
	keptPeople    = 10_000
	lookupsAtOnce = 3
	oneLookup     = 2 * time.Second
	allLookups    = 4 * time.Second
	longestName   = 80
)

type People struct {
	now    func() time.Time
	slots  chan struct{}
	mu     sync.Mutex
	known  map[string]person
	paused map[string]time.Time
}

type person struct {
	User
	at time.Time
}

func NewPeople(now func() time.Time) *People {
	return &People{now: now, slots: make(chan struct{}, lookupsAtOnce), known: map[string]person{}, paused: map[string]time.Time{}}
}

func (p *People) Of(ctx context.Context, c *Client, team string, ids []string) map[string]User {
	ctx, cancel := context.WithTimeout(ctx, allLookups)
	defer cancel()
	var wait sync.WaitGroup
	for _, id := range ids {
		if _, ok := p.recall(team, id); !ok {
			wait.Go(func() { p.look(ctx, c, team, id) })
		}
	}
	wait.Wait()
	out := map[string]User{}
	for _, id := range ids {
		if u, ok := p.recall(team, id); ok {
			out[id] = u
		}
	}
	return out
}

func (p *People) recall(team, id string) (User, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	known, ok := p.known[team+" "+id]
	return known.User, ok && p.now().Sub(known.at) < keepPerson
}

func (p *People) look(ctx context.Context, c *Client, team, id string) {
	select {
	case <-ctx.Done():
		return
	case p.slots <- struct{}{}:
	}
	defer func() { <-p.slots }()
	p.mu.Lock()
	limited := p.now().Before(p.paused[team])
	p.mu.Unlock()
	if limited {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, oneLookup)
	defer cancel()
	var out struct{ User User }
	err := c.transport.Call(ctx, c.token, "users.info", slacktransport.Params{"user": id}, &out)
	p.mu.Lock()
	defer p.mu.Unlock()
	if e, ok := errors.AsType[*slacktransport.Error](err); ok && e.RetryAfter > 0 {
		if until := p.now().Add(e.RetryAfter); until.After(p.paused[team]) {
			p.paused[team] = until
		}
	}
	if err != nil {
		return
	}
	if len(p.known) >= keptPeople {
		clear(p.known)
	}
	p.known[team+" "+id] = person{out.User, p.now()}
}

func (u User) Shown() string {
	for _, name := range []string{u.Profile.DisplayName, u.Profile.RealName, u.RealName} {
		if name = cleanName(name); name != "" {
			return name
		}
	}
	return ""
}

func cleanName(name string) string {
	runes := []rune(strings.TrimSpace(control.ReplaceAllString(name, "")))
	return strings.TrimSpace(string(runes[:min(len(runes), longestName)]))
}

var (
	control = regexp.MustCompile(`\p{Cc}+`)
	mention = regexp.MustCompile(`<@([UW][A-Z0-9]+)(?:\|[^>]*)?>`)
)

func MentionedIn(text string) []string {
	var out []string
	for _, m := range mention.FindAllStringSubmatch(text, -1) {
		out = append(out, m[1])
	}
	return out
}
