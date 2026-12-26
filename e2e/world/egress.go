package world

import (
	"os/exec"
	"strings"
	"syscall"
	"testing"

	"lumi/e2e/program"
)

func Egress(t testing.TB, env map[string]string) *Process {
	t.Helper()
	p := launch(t, exec.Command(program.Build(t), "egress"), env)
	t.Cleanup(func() {
		p.end(syscall.SIGTERM)
		out := p.Log()
		if strings.Contains(out, "DATA RACE") || strings.Contains(out, "panic:") {
			t.Error("the proxy raced or panicked")
		}
		if t.Failed() {
			t.Logf("log of the proxy:\n%s", out)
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
