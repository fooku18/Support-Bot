//go:build !linux

package codemode

import "time"

func reserve() (*block, error) { return &block{bytes: make([]byte, memoryBytes)}, nil }

func (b *block) empty() { clear(b.bytes[:b.used]) }

func takeAtMost(uint64, time.Duration) error { return nil }
