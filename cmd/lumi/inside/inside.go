package inside

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"lumi/internal/sandbox/daemon"
	"lumi/internal/sandbox/shim"
)

func Run(args []string) bool {
	switch name := filepath.Base(args[0]); {
	case name == "docker" || name == "docker-compose":
		code, err := shim.Run(name, args[1:])
		if err != nil {
			fmt.Fprintln(os.Stderr, "docker:", err)
		}
		os.Exit(code)
	case len(args) > 1 && args[1] == "sandbox-run":
		code, err := daemon.Supervise(args[2:])
		fail(err)
		os.Exit(code)
	case len(args) == 2 && args[1] == "sandbox":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		fail(daemon.Serve(ctx))
	default:
		return false
	}
	return true
}

func fail(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "lumi:", err)
		os.Exit(1)
	}
}
