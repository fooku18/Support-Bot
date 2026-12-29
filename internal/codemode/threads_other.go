//go:build !linux || !cgo

package codemode

func startWithSmallThreads() error { return nil }
