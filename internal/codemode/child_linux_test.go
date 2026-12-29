package codemode

import (
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"

	"lumi/internal/spec"
)

func mostOfAChild() int64 {
	var used syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_CHILDREN, &used)
	return used.Maxrss << 10
}

func TestTheThreadsOfTheReaderFitIntoItsLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-14")
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const starts, atOnce = 400, 8
	const raised = `most=$(ulimit -Hs); [ "$most" != unlimited ] && [ "$most" -lt 65536 ] || most=65536; ulimit -Ss "$most" && exec "$0"`
	var all sync.WaitGroup
	for range atOnce {
		all.Go(func() {
			for range starts / atOnce {
				child := exec.CommandContext(t.Context(), "bash", "-c", raised, self)
				child.Env = []string{removeTypes + "=1", "GOMAXPROCS=1", "GORACE=atexit_sleep_ms=0"}
				child.Stdin = strings.NewReader("return 1")
				if said, err := child.CombinedOutput(); err != nil {
					t.Errorf("with threads of 64 MiB, or what this machine allows, the reader ends with %v: %.300s", err, said)
					return
				}
			}
		})
	}
	all.Wait()
}
