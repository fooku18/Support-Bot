package world

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strings"
	"time"

	"lumi/e2e/patience"
)

type Outcome struct {
	Out, Err string
	Code     int
}

func (w *World) Run(input string, args ...string) Outcome {
	w.T.Helper()
	ctx, cancel := context.WithTimeout(w.T.Context(), patience.For(time.Minute))
	defer cancel()
	cmd := exec.CommandContext(ctx, w.bin, args...)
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

func (w *World) Command(args ...string) string {
	w.T.Helper()
	got := w.Run("", args...)
	if got.Code != 0 {
		w.T.Fatalf("lumi %s ends with %d: %s", args[0], got.Code, got.Err)
	}
	return strings.TrimSpace(got.Out)
}
