package codemode

import "syscall"

func reserve() (*block, error) {
	bytes, err := syscall.Mmap(-1, 0, memoryBytes, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	return &block{bytes: bytes}, err
}

func (b *block) empty() {
	if syscall.Madvise(b.bytes, syscall.MADV_DONTNEED) != nil {
		clear(b.bytes[:b.used])
	}
}
