package fakemodel

import "context"

type gate struct {
	open    chan struct{}
	waiting int
}

func (m *Model) gate(name string) *gate {
	if m.gates[name] == nil {
		m.gates[name] = &gate{open: make(chan struct{})}
	}
	return m.gates[name]
}

func (m *Model) wait(ctx context.Context, name string) bool {
	m.mu.Lock()
	g := m.gate(name)
	g.waiting++
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		g.waiting--
	}()
	select {
	case <-ctx.Done():
		return false
	case <-g.open:
		return true
	}
}

func (m *Model) Open(name string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	close(m.gate(name).open)
}

func (m *Model) Waits(name string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	g := m.gate(name)
	select {
	case <-g.open:
		return false
	default:
		return g.waiting > 0
	}
}

func (m *Model) failures(text string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failed[text]++
	return m.failed[text] - 1
}
