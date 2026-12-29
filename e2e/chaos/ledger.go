package chaos

import (
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
)

type said struct {
	token, channel, thread, ts, user string
	text                             string
	mention                          bool
	gone                             bool
	at                               time.Time
}

type line struct {
	at          time.Time
	where, text string
}

type ledger struct {
	mu      sync.Mutex
	said    []*said
	story   []line
	hooks   map[string]string
	planned map[string]int
}

func (l *ledger) note(where, format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.story = append(l.story, line{time.Now(), where, fmt.Sprintf(format, args...)})
}

func (l *ledger) add(one *said) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.said = append(l.said, one)
}

func (l *ledger) all() []said {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]said, 0, len(l.said))
	for _, one := range l.said {
		out = append(out, *one)
	}
	return out
}

func (l *ledger) forget(ts string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, one := range l.said {
		if one.ts == ts {
			one.gone = true
		}
	}
}

func (l *ledger) lines(where ...string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for _, one := range l.story {
		if len(where) == 0 || slices.Contains(where, one.where) {
			out = append(out, one.at.UTC().Format("15:04:05.000")+" "+one.where+": "+strings.ReplaceAll(one.text, "\n", " ⏎ "))
		}
	}
	return out
}
