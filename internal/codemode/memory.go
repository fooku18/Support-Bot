package codemode

const (
	memoryPages = 1024
	memoryBytes = memoryPages << 16
)

type block struct {
	bytes []byte
	used  uint64
}

func (b *block) Reallocate(size uint64) []byte {
	b.used = size
	return b.bytes[:size]
}

func (b *block) Free() {}
