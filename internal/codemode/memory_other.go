//go:build !linux

package codemode

func reserve() (*block, error) { return &block{bytes: make([]byte, memoryBytes)}, nil }

func (b *block) empty() { clear(b.bytes[:b.used]) }

func takeAtMost(uint64) error { return nil }
