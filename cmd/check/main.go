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

const usage = `go run ./cmd/check                 the whole gate
go run ./cmd/check fast            everything that needs no Docker
go run ./cmd/check test ./internal/run/... [-run Name]
                                   tests in the gate's Linux container, with the race detector
go run ./cmd/check prove [ID ...]  apply the stored break of a requirement and see its test fail
                                   (no ID: all requirements; the gate replays the changed ones)
go run ./cmd/check report          the slowest tests and proofs, and the tests that failed only at times
go run ./cmd/check down            remove the gate's containers`

type step struct {
	name string
	run  func() (note string, err error)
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
	if len(args) == 0 {
		return gate()
	}
	switch args[0] {
	case "fast":
		return steps(fast)
	case "test":
		return test(args[1:])
	case "prove":
		return prove(args[1:])
	case "report":
		return alone(job{Report: true})
	case "down":
		return stopLab()
	case "inside":
		return inside(args[1:])
	}
	fmt.Println(usage)
	return nil
}

var fast = []step{
	{"format", quiet(checkFormat)},
	{"lint", quiet(checkLint)},
	{"boundaries", quiet(checkBoundaries)},
	{"specs", quiet(checkSpecs)},
	{"public content", quiet(checkPublic)},
}

func quiet(check func() error) func() (string, error) {
	return func() (string, error) { return "", check() }
}

func gate() error {
	if err := startPostgres(); err != nil {
		return err
	}
	tests, dockerTests, err := testJobs(packages, "")
	if err != nil {
		return err
	}
	proofs, dockerProofs, err := proofJobs(nil)
	if err != nil {
		return err
	}
	first := append(fast, step{"dead code", checkDeadCode}, step{"vulnerabilities", quiet(checkVulnerabilities)}, step{"tests", tests.run})
	second := []step{{"proofs", proofs.run}}
	if withDocker := dockerTests.with(dockerProofs); withDocker.any() {
		second = append(second, step{"tests that start containers", withDocker.run})
	}
	return steps(first, second)
}

func test(args []string) error {
	var pkgs []string
	name := ""
	for i := 0; i < len(args); i++ {
		if args[i] == "-run" && i+1 < len(args) {
			i++
			name = args[i]
			continue
		}
		pkgs = append(pkgs, args[i])
	}
	if len(pkgs) == 0 {
		pkgs = packages
	}
	plain, docker, err := testJobs(pkgs, name)
	return errors.Join(err, alone(plain, docker))
}

func prove(ids []string) error {
	plain, docker, err := proofJobs(ids)
	if err != nil {
		return err
	}
	plain.Changed, docker.Changed = false, false
	return alone(plain, docker)
}

func alone(jobs ...job) error {
	if err := startPostgres(); err != nil {
		return err
	}
	var failed []error
	for _, j := range jobs {
		if !j.any() {
			continue
		}
		note, err := j.run()
		if note != "" {
			fmt.Println(note)
		}
		failed = append(failed, err)
	}
	return errors.Join(failed...)
}

func steps(groups ...[]step) error {
	for i, group := range groups {
		var failed []string
		var wait sync.WaitGroup
		var print sync.Mutex
		for _, s := range group {
			wait.Go(func() {
				start := time.Now()
				note, err := s.run()
				took := time.Since(start).Round(100 * time.Millisecond)
				print.Lock()
				defer print.Unlock()
				if err != nil {
					failed = append(failed, s.name)
					fmt.Printf("FAIL %s (%s)\n%s\n\n", s.name, took, indent(err.Error()))
					return
				}
				fmt.Printf("ok   %s (%s) %s\n", s.name, took, note)
			})
		}
		wait.Wait()
		if len(failed) > 0 {
			for _, rest := range groups[i+1:] {
				for _, s := range rest {
					fmt.Printf("not run: %s\n", s.name)
				}
			}
			return fmt.Errorf("the gate failed: %s", strings.Join(failed, ", "))
		}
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
