package codemode

import "syscall"

func mostOfAChild() int64 {
	var used syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_CHILDREN, &used)
	return used.Maxrss << 10
}
