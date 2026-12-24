package fakeslack

import "time"

type Limit struct {
	Calls int
	Per   time.Duration
	Least time.Duration
	Now   func() time.Time
}

type rate struct {
	taken []time.Time
	until time.Time
}

func (s *Slack) Limit(l Limit) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.limit, s.rates = l, map[string]*rate{}
}

func (s *Slack) tooOften(method string) (wait time.Duration) {
	l := s.limit
	if l.Calls == 0 {
		return 0
	}
	r, now := s.rates[method], l.Now()
	if r == nil {
		r = &rate{}
		s.rates[method] = r
	}
	if now.Before(r.until) {
		return r.until.Sub(now)
	}
	for len(r.taken) > 0 && now.Sub(r.taken[0]) >= l.Per {
		r.taken = r.taken[1:]
	}
	if len(r.taken) < l.Calls {
		r.taken = append(r.taken, now)
		return 0
	}
	r.until = now.Add(max(l.Least, l.Per-now.Sub(r.taken[0])))
	return r.until.Sub(now)
}
