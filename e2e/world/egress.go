package world

import (
	"os/exec"
	"syscall"
	"testing"

	"lumi/e2e/program"
)

func Egress(t testing.TB, env map[string]string) *Process {
	t.Helper()
	p := launch(t, exec.Command(program.Build(t), "egress"), env)
	t.Cleanup(func() {
		p.end(syscall.SIGTERM)
		if t.Failed() {
			t.Logf("log of the proxy:\n%s", p.out)
		}
	})
	return p
}

func (p *Process) Ended() string {
	p.t.Helper()
	p.await("the end of the process", func() bool {
		select {
		case <-p.done:
			return true
		default:
			return false
		}
	})
	return p.out.String()
}
