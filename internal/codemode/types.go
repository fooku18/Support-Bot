package codemode

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime/debug"
	"strings"
	"time"

	"github.com/evanw/esbuild/pkg/api"
)

const (
	removeTypes  = "LUMI_REMOVE_TYPES"
	longestParse = 5 * time.Second
	mostCode     = 1 << 20
	invalid      = 3
	wrapped      = "async function script() {\n%s\n}"
)

func init() {
	if os.Getenv(removeTypes) != "" {
		debug.SetMaxStack(64 << 20)
		time.AfterFunc(longestParse, func() { os.Exit(1) })
		if err := takeAtMost(memoryBytes); err != nil {
			panic(err)
		}
		os.Exit(answerParent())
	}
}

func answerParent() int {
	program, err := io.ReadAll(os.Stdin)
	if err != nil {
		return 1
	}
	out := api.Transform(fmt.Sprintf(wrapped, program), api.TransformOptions{Loader: api.LoaderTS, Target: api.ES2023})
	if len(out.Code) > mostCode {
		return 1
	}
	if len(out.Errors) == 0 {
		os.Stdout.Write(out.Code)
		return 0
	}
	first := out.Errors[0]
	if at := first.Location; at != nil {
		last := strings.Count(string(program), "\n") + 1
		fmt.Printf("line %d, column %d: ", min(max(at.Line-1, 1), last), at.Column+1)
	}
	fmt.Print(first.Text)
	return invalid
}

func javascript(ctx context.Context, program string) (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	child := exec.CommandContext(ctx, self)
	child.Env = []string{removeTypes + "=1", "GOMAXPROCS=1", "GORACE=atexit_sleep_ms=0"}
	child.Stdin = strings.NewReader(program)
	out, err := child.Output()
	ended, ok := errors.AsType[*exec.ExitError](err)
	switch {
	case ok && ended.ExitCode() == invalid:
		return "", &problem{"SyntaxError", string(out)}
	case ok:
		return "", &problem{"SyntaxError", "the program is nested too deeply or grows too large when it is read; write it flatter and shorter"}
	}
	return string(out), err
}
