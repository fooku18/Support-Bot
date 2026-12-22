package depot

import (
	"context"
	"os/exec"
	"strconv"
)

const mostMemory = 2 << 20

func bounded(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := command(ctx, dir, args...)
	limited := []string{"sh", "-c", `ulimit -v "$1" && shift && exec "$@"`, "sh", strconv.Itoa(mostMemory)}
	shell, err := exec.LookPath("sh")
	if err != nil {
		cmd.Err = err
		return cmd
	}
	cmd.Args, cmd.Path = append(limited, cmd.Args...), shell
	return cmd
}
