//go:build linux && cgo

package codemode

import (
	"os"
	"syscall"
)

const threadStack = 1 << 20

func startWithSmallThreads() error {
	var stack syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_STACK, &stack); err != nil || stack.Cur <= threadStack {
		return err
	}
	stack.Cur = threadStack
	if err := syscall.Setrlimit(syscall.RLIMIT_STACK, &stack); err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	return syscall.Exec(self, os.Args, os.Environ())
}
