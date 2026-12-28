package codemode

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime/debug"
	"slices"
	"strings"
	"time"

	"github.com/evanw/esbuild/pkg/api"
)

const (
	removeTypes  = "LUMI_REMOVE_TYPES"
	longestParse = 5 * time.Second
	mostCode     = 1 << 20
	invalid      = 3
	tooMuch      = 4
	wrapped      = "async function script() {\n%s\n}"
)

func init() {
	if os.Getenv(removeTypes) != "" {
		if err := startWithSmallThreads(); err != nil {
			panic(err)
		}
		debug.SetMaxStack(64 << 20)
		if err := takeAtMost(memoryBytes, longestParse); err != nil {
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
		return tooMuch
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
		return "", whyItEnded(ended)
	}
	return string(out), err
}

var limitsReached = []string{"out of memory", "cannot allocate memory", "failed to allocate", "stack exceeds"}

func whyItEnded(ended *exec.ExitError) error {
	said := string(ended.Stderr)
	atALimit := slices.ContainsFunc(limitsReached, func(limit string) bool { return strings.Contains(said, limit) })
	if ended.ExitCode() == tooMuch || atALimit || ended.UserTime()+ended.SystemTime() > longestParse-time.Second {
		return &problem{"SyntaxError", "the program is nested too deeply or grows too large when it is read; write it flatter and shorter"}
	}
	first, _, _ := strings.Cut(strings.TrimSpace(said), "\n")
	return fmt.Errorf("the script did not run, and this is not its fault: the process that removes its types ended early; run it once more (%w: %.200s)", ended, first)
}
