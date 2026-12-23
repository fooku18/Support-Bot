package world

import (
	"bytes"
	"errors"
	"os/exec"
	"strings"
)

type Outcome struct {
	Out, Err string
	Code     int
}

func (w *World) Run(input string, args ...string) Outcome {
	w.T.Helper()
	cmd := exec.CommandContext(w.T.Context(), w.bin, args...)
	for k, v := range w.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	var out, failure bytes.Buffer
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(input), &out, &failure
	err := cmd.Run()
	if exit := (*exec.ExitError)(nil); err != nil && !errors.As(err, &exit) {
		w.T.Fatal(err)
	}
	return Outcome{Out: out.String(), Err: failure.String(), Code: cmd.ProcessState.ExitCode()}
}
