package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

type experiment struct {
	id     string
	claims []claim
	proof
}

func experiments() ([]experiment, error) {
	proofs, err := readProofs()
	if err != nil {
		return nil, err
	}
	claims, err := readClaims()
	if err != nil {
		return nil, err
	}
	var out []experiment
	for _, id := range slices.SortedFunc(maps.Keys(proofs), byNumber) {
		out = append(out, experiment{id, claims[id], proofs[id]})
	}
	return out, nil
}

func (e experiment) docker() bool {
	return slices.ContainsFunc(e.claims, func(c claim) bool { return c.Docker })
}

func proofJobs(ids []string) (plain, docker job, err error) {
	all, err := experiments()
	if err != nil {
		return plain, docker, err
	}
	plain = job{Changed: true, Explain: len(ids) > 0}
	docker = job{Changed: true, Explain: len(ids) > 0, Docker: true}
	left := slices.Clone(ids)
	for _, e := range all {
		if len(ids) > 0 && !slices.Contains(ids, e.id) {
			continue
		}
		left = slices.DeleteFunc(left, func(id string) bool { return id == e.id })
		if e.docker() {
			docker.Proofs = append(docker.Proofs, e.id)
		} else {
			plain.Proofs = append(plain.Proofs, e.id)
		}
	}
	if len(left) > 0 {
		return plain, docker, fmt.Errorf("no proof for %s; add the smallest edit that breaks it to %s", strings.Join(left, ", "), proofFile(left[0]))
	}
	return plain, docker, nil
}

const theJudge = "cmd/check/proofs.go"

func (e experiment) fingerprint() string {
	h := sha256.New()
	json.NewEncoder(h).Encode(e.proof)
	json.NewEncoder(h).Encode(e.claims)
	add := func(name string) {
		if src, err := os.Open(name); err == nil {
			io.WriteString(h, name)
			io.Copy(h, src)
			src.Close()
		}
	}
	add(theJudge)
	dirs := []string{path.Dir(e.File)}
	for _, c := range e.claims {
		dirs = append(dirs, strings.TrimPrefix(c.Package, "./"))
	}
	slices.Sort(dirs)
	for _, dir := range slices.Compact(dirs) {
		filepath.WalkDir(dir, func(name string, f fs.DirEntry, err error) error {
			switch {
			case err != nil:
			case !f.IsDir():
				add(name)
			case name != dir && isPackage(name):
				return fs.SkipDir
			}
			return nil
		})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func isPackage(dir string) bool {
	files, _ := filepath.Glob(filepath.Join(dir, "*.go"))
	return len(files) > 0
}

func (e experiment) record() string { return filepath.Join("proofs", e.fingerprint()) }

func (e experiment) proven() (seconds float64, ok bool) {
	text, err := os.ReadFile(filepath.Join(records, e.record()))
	last := strings.Fields(string(text))
	if len(last) > 0 {
		seconds, _ = strconv.ParseFloat(last[len(last)-1], 64)
	}
	return seconds, err == nil
}

var (
	building, running chan struct{}
	provesNothing     = regexp.MustCompile(`no test database|the program does not build|(?i:no space left on device)`)
)

func watchDatabase() (lost func() bool, err error) {
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, os.Getenv("LUMI_TEST_DATABASE_URL"))
	if err != nil {
		return nil, err
	}
	var gone atomic.Bool
	go func() {
		conn.WaitForNotification(ctx)
		gone.Store(true)
	}()
	return gone.Load, nil
}

func runProofs(j job) error {
	all, err := experiments()
	if err != nil {
		return err
	}
	unchanged := 0
	all = slices.DeleteFunc(all, func(e experiment) bool {
		if !slices.Contains(j.Proofs, e.id) {
			return true
		}
		if _, known := e.proven(); !known || !j.Changed {
			return false
		}
		unchanged++
		return true
	})
	lost, err := watchDatabase()
	if err != nil {
		return err
	}
	failures := make([]error, len(all))
	var wait sync.WaitGroup
	building, running = make(chan struct{}, places()), make(chan struct{}, 2*places())
	for i, e := range all {
		wait.Go(func() {
			start := time.Now()
			text, err := e.run()
			if err == nil && lost() {
				err = errors.New("the test database ended meanwhile, which proves nothing; run it again")
			}
			if failures[i] = err; err != nil {
				os.Remove(filepath.Join(records, e.record()))
				return
			}
			remember(e.record(), fmt.Sprintf("%.1f", time.Since(start).Seconds()))
			if j.Explain {
				fmt.Printf("%s fails as it should when broken (%s):\n%s\n", e.id, e.Break, indent(tail(text, 12)))
			}
		})
	}
	wait.Wait()
	var bad []string
	for i, err := range failures {
		if err != nil {
			bad = append(bad, all[i].id+": "+err.Error())
		}
	}
	fmt.Printf("%d proven", len(all)-len(bad))
	if unchanged > 0 {
		fmt.Printf(", %d proven before", unchanged)
	}
	fmt.Println()
	return problems(bad)
}

func (e experiment) run() (string, error) {
	if len(e.claims) == 0 {
		return "", errors.New("no test claims it; call spec.Covers in the test that fails without it")
	}
	broken, err := e.apply()
	if err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp("", "proof-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	root, err := os.Getwd()
	if err != nil {
		return "", err
	}
	file, overlay := filepath.Join(dir, "broken"), filepath.Join(dir, "overlay.json")
	replace, err := json.Marshal(map[string]any{"Replace": map[string]string{filepath.Join(root, e.File): file}})
	if err := errors.Join(err, os.WriteFile(file, []byte(broken), 0o644), os.WriteFile(overlay, replace, 0o644)); err != nil {
		return "", err
	}
	tests := map[string][]string{}
	for _, c := range e.claims {
		tests[c.Package] = append(tests[c.Package], c.Test)
	}
	for _, pkg := range slices.SortedFunc(maps.Keys(tests), e.nearest) {
		text, err := e.test(dir, overlay, pkg, tests[pkg])
		if err != nil || text != "" {
			return text, err
		}
	}
	return "", fmt.Errorf("its test still passes with the behaviour broken (%s); strengthen the test", e.Break)
}

func (e experiment) nearest(a, b string) int {
	distance := func(pkg string) int {
		switch {
		case pkg == "./"+path.Dir(e.File):
			return 0
		case strings.HasPrefix(pkg, "./internal/"):
			return 1
		}
		return 2
	}
	return cmp.Or(cmp.Compare(distance(a), distance(b)), strings.Compare(a, b))
}

func (e experiment) test(dir, overlay, pkg string, tests []string) (string, error) {
	flags := "GOFLAGS=" + os.Getenv("GOFLAGS") + " -overlay=" + overlay
	binary := filepath.Join(dir, "test")
	args := []string{"test", "-c", "-vet=off", "-ldflags=-s -w", "-p=4", "-o", binary}
	if e.docker() {
		args = append(args, "-tags=docker")
	}
	build := exec.Command("go", append(args, pkg)...)
	build.Env = append(os.Environ(), flags)
	building <- struct{}{}
	out, err := build.CombinedOutput()
	<-building
	if err != nil {
		return "", fmt.Errorf("the broken code does not compile, which proves nothing; choose another edit\n%s", tail(string(out), 8))
	}
	run := exec.Command(binary, "-test.failfast", "-test.timeout=3m", "-test.run=^("+strings.Join(tests, "|")+")$")
	run.Dir = pkg
	run.Env = append(os.Environ(), flags, "LUMI_E2E_RACE=off", "LUMI_TEST_PATIENCE=20s")
	run.WaitDelay = time.Minute
	running <- struct{}{}
	out, err = run.CombinedOutput()
	<-running
	os.Remove(binary)
	text := string(out)
	switch {
	case err != nil && provesNothing.MatchString(text):
		return "", fmt.Errorf("its test in %s failed for a reason of its own, which proves nothing; run it again, or choose another edit\n%s", pkg, tail(text, 15))
	case strings.Contains(text, "no tests to run"):
		return "", fmt.Errorf("the gate does not run its test in %s; look at the build constraint of the file", pkg)
	case err == nil:
		return "", nil
	case strings.Contains(text, "panic: test timed out"):
		return "", fmt.Errorf("its test in %s hangs when the behaviour is broken; let it wait with rig.Eventually or patience.For and say what it waited for\n%s", pkg, tail(text, 8))
	case !strings.Contains(text, "--- FAIL"):
		return "", fmt.Errorf("the test did not fail by itself\n%s", tail(text, 15))
	}
	return text, nil
}
