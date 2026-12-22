//go:build linux

package daemon

import (
	"context"
	"errors"
)

type engine struct {
	socket string
}

func (d *Daemon) installDocker() error { return nil }

func (d *Daemon) serveDocker(context.Context) (stop func(), err error) { return func() {}, nil }

func Docker([]string) error { return errors.New("not built yet") }
