//go:build !linux

package codemode

func reserve() (*block, error) { return &block{bytes: make([]byte, memoryBytes)}, nil }

func (b *block) empty() { clear(b.bytes[:b.used]) }
