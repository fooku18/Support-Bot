package patience

import (
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

const clockOfTheThread = 3

func Work(do func()) time.Duration {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	before := used()
	do()
	return used() - before
}

func used() time.Duration {
	var t syscall.Timespec
	syscall.Syscall(syscall.SYS_CLOCK_GETTIME, clockOfTheThread, uintptr(unsafe.Pointer(&t)), 0)
	return time.Duration(t.Nano())
}
