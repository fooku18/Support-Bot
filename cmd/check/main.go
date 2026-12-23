package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const usage = `go run ./cmd/check                 the whole gate, up to 20 minutes after a change that many packages see
go run ./cmd/check fast            everything that needs no Docker
go run ./cmd/check test ./internal/run/... [-run Name]
                                   tests in the gate's Linux container, with the race detector
go run ./cmd/check prove [ID ...]  apply the stored break of a requirement and see its test fail
                                   (no ID: all requirements; the gate replays the changed ones)
go run ./cmd/check down            remove the gate's containers`

type step struct {
	name string
	run  func() error
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	root, err := repoRoot()
	if err != nil {
		return err
	}
	if err := os.Chdir(root); err != nil {
		return err
	}
	fast := []step{
		{"format", checkFormat},
		{"lint", checkLint},
		{"boundaries", checkBoundaries},
		{"specs", checkSpecs},
		{"links", checkLinks},
		{"public content", checkPublic},
	}
	if len(args) == 0 {
		var tested error
		return steps(append(fast, step{"dead code", checkDeadCode}, step{"vulnerabilities", checkVulnerabilities}),
			[]step{{"tests", func() error {
				tested = runTests(packages, "")
				return tested
			}}},
			[]step{{"proofs", func() error {
				if tested != nil {
					return errors.New("not replayed: a proof means nothing while tests fail without it")
				}
				return proveChanged()
			}}})
	}
	switch args[0] {
	case "fast":
		return steps(fast)
	case "test":
		pkgs, name := testArgs(args[1:])
		return runTests(pkgs, name)
	case "prove":
		return prove(args[1:])
	case "down":
		return stopLab()
	}
	fmt.Println(usage)
	return nil
}

func steps(groups ...[]step) error {
	var failed []string
	for _, group := range groups {
		var wait sync.WaitGroup
		var print sync.Mutex
		for _, s := range group {
			wait.Go(func() {
				start := time.Now()
				err := s.run()
				took := time.Since(start).Round(100 * time.Millisecond)
				print.Lock()
				defer print.Unlock()
				if err != nil {
					name := s.name
					if tests, ok := errors.AsType[testsFailed](err); ok {
						name += " (" + strings.Join(tests.names, ", ") + ")"
					}
					failed = append(failed, name)
					fmt.Printf("FAIL %s (%s)\n%s\n\n", s.name, took, indent(err.Error()))
					return
				}
				fmt.Printf("ok   %s (%s)\n", s.name, took)
			})
		}
		wait.Wait()
	}
	if len(failed) > 0 {
		return fmt.Errorf("the gate failed: %s", strings.Join(failed, ", "))
	}
	fmt.Println("the gate passed")
	return nil
}

func indent(s string) string {
	return "  " + strings.ReplaceAll(strings.TrimSpace(s), "\n", "\n  ")
}

func repoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("run this inside the repository")
		}
		dir = parent
	}
}
