package slacktool

import (
	"sync"
	"time"

	"lumi/internal/access"
)

const keepAction = 24 * time.Hour

type Actions struct {
	now  func() time.Time
	mu   sync.Mutex
	kept map[access.Subject]action
}

type action struct {
	token  string
	source string
	since  time.Time
}

func NewActions(now func() time.Time) *Actions {
	return &Actions{now: now, kept: map[access.Subject]action{}}
}

func owner(s access.Subject) access.Subject {
	s.Source = ""
	return s
}

func (a *Actions) Keep(s access.Subject, token string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for by, one := range a.kept {
		if a.old(one) {
			delete(a.kept, by)
		}
	}
	if s.Source >= a.kept[owner(s)].source {
		a.kept[owner(s)] = action{token, s.Source, a.now()}
	}
}

func (a *Actions) GoOn(in, from access.Subject) {
	if one, ok := a.of(from); ok {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.kept[owner(in)] = action{one.token, in.Source, one.since}
	}
}

func (a *Actions) Allow(s access.Subject) bool {
	_, ok := a.of(s)
	return ok
}

func (a *Actions) of(s access.Subject) (action, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	one, ok := a.kept[owner(s)]
	return one, ok && !a.old(one)
}

func (a *Actions) old(one action) bool { return a.now().Sub(one.since) > keepAction }

func (a *Actions) drop(s access.Subject, refused action) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.kept[owner(s)] == refused {
		delete(a.kept, owner(s))
	}
}
