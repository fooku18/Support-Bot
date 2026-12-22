package world

import (
	"os/exec"
	"syscall"
	"testing"
)

func Egress(t testing.TB, env map[string]string) *Process {
	t.Helper()
	bin, err := compile()
	if err != nil {
		t.Fatal(err)
	}
	p := launch(t, exec.Command(bin, "egress"), env)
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
