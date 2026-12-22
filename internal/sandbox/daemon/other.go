//go:build !linux

package daemon

import (
	"context"
	"errors"
)

var errLinux = errors.New("a sandbox runs on Linux only")

func Serve(context.Context) error { return errLinux }

func Supervise([]string) (int, error) { return 1, errLinux }

func Docker([]string) error { return errLinux }
