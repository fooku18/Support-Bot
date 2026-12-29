package codemode

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
)

func reserve() (*block, error) {
	bytes, err := syscall.Mmap(-1, 0, memoryBytes, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	return &block{bytes: bytes}, err
}

func (b *block) empty() {
	if syscall.Madvise(b.bytes, syscall.MADV_DONTNEED) != nil {
		clear(b.bytes[:b.used])
	}
}

func takeAtMost(more uint64, work time.Duration) error {
	pages, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return err
	}
	var size, resident, shared, text, library, data uint64
	if _, err := fmt.Sscan(string(pages), &size, &resident, &shared, &text, &library, &data); err != nil {
		return err
	}
	most := data*uint64(os.Getpagesize()) + more
	seconds := uint64(work / time.Second)
	return errors.Join(
		syscall.Setrlimit(syscall.RLIMIT_DATA, &syscall.Rlimit{Cur: most, Max: most}),
		syscall.Setrlimit(syscall.RLIMIT_CPU, &syscall.Rlimit{Cur: seconds, Max: seconds}),
	)
}
