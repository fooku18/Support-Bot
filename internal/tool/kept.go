package tool

import (
	"sync"

	"lumi/internal/settings"
)

type Kept[T any] struct {
	mu   sync.Mutex
	held map[string]kept[T]
}

type kept[T any] struct {
	version int
	value   T
}

func (k *Kept[T]) For(c settings.Connection, fresh func() T) T {
	k.mu.Lock()
	defer k.mu.Unlock()
	now, ok := k.held[c.ID]
	if ok && now.version > c.Version {
		return fresh()
	}
	if !ok || now.version < c.Version {
		now = kept[T]{c.Version, fresh()}
		if k.held == nil {
			k.held = map[string]kept[T]{}
		}
		k.held[c.ID] = now
	}
	return now.value
}
