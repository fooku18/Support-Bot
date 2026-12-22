//go:build linux

package daemon

import (
	"context"
	"errors"
	"regexp"

	"lumi/internal/sandbox"
)

var mediaName = regexp.MustCompile(`^(screenshot|video)-[0-9A-Za-z-]+\.(png|mp4)$`)

func (d *Daemon) screenshot(context.Context, sandbox.Page) (sandbox.Media, error) {
	return sandbox.Media{}, errors.New("not built yet")
}

func (d *Daemon) video(context.Context, sandbox.Page) (sandbox.Media, error) {
	return sandbox.Media{}, errors.New("not built yet")
}
