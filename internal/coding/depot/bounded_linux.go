package depot

import (
	"context"
	"os/exec"
	"slices"
	"strconv"
)

const mostMemory = 1 << 20

var frugal = []string{"-c", "core.packedGitWindowSize=32m", "-c", "core.packedGitLimit=256m"}

func bounded(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := command(ctx, dir, slices.Concat(frugal, args)...)
	limited := []string{"sh", "-c", `ulimit -c 0 && ulimit -v "$1" && shift && exec "$@"`, "sh", strconv.Itoa(mostMemory)}
	shell, err := exec.LookPath("sh")
	if err != nil {
		cmd.Err = err
		return cmd
	}
	cmd.Args, cmd.Path = append(limited, cmd.Args...), shell
	return cmd
}
