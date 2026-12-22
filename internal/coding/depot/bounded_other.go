//go:build !linux

package depot

import (
	"context"
	"os/exec"
)

func bounded(ctx context.Context, dir string, args ...string) *exec.Cmd {
	return command(ctx, dir, args...)
}
