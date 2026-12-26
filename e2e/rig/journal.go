package rig

import (
	"bytes"
	"strings"
	"sync"
)

type Journal struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (j *Journal) Write(p []byte) (int, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.text.Write(p)
}

func (j *Journal) String() string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.text.String()
}

func (r *Rig) Logged() string { return r.journal.String() }

func (r *Rig) Errors() (out string) {
	for line := range strings.Lines(r.Logged()) {
		if strings.Contains(line, " level=ERROR ") {
			out += line
		}
	}
	return out
}
