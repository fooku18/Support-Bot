package main

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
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
		e := experiment{id, claims[id], proofs[id]}
		if plain := slices.DeleteFunc(slices.Clone(e.claims), func(c claim) bool { return c.Docker }); len(plain) > 0 {
			e.claims = plain
		}
		out = append(out, e)
	}
	return out, nil
}

func (e experiment) docker() bool { return len(e.claims) > 0 && e.claims[0].Docker }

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

func (e experiment) fingerprint() string {
	h := sha256.New()
	json.NewEncoder(h).Encode(e.proof)
	json.NewEncoder(h).Encode(e.claims)
	dirs := []string{path.Dir(e.File)}
	for _, c := range e.claims {
		dirs = append(dirs, strings.TrimPrefix(c.Package, "./"))
	}
	slices.Sort(dirs)
	for _, dir := range slices.Compact(dirs) {
		files, _ := os.ReadDir(dir)
		for _, f := range files {
			name := filepath.Join(dir, f.Name())
			if src, err := os.Open(name); err == nil && !f.IsDir() {
				io.WriteString(h, name)
				io.Copy(h, src)
				src.Close()
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (e experiment) proven() (seconds float64, ok bool) {
	text, err := os.ReadFile(filepath.Join(records, "proofs", e.fingerprint()))
	last := strings.Fields(string(text))
	if len(last) > 0 {
		seconds, _ = strconv.ParseFloat(last[len(last)-1], 64)
	}
	return seconds, err == nil
}

func runProofs(j job) error {
	all, err := experiments()
	if err != nil {
		return err
	}
	all = slices.DeleteFunc(all, func(e experiment) bool {
		_, known := e.proven()
		return !slices.Contains(j.Proofs, e.id) || j.Changed && known
	})
	failures := make([]error, len(all))
	var wait sync.WaitGroup
	places := make(chan struct{}, atOnce())
	for i, e := range all {
		wait.Go(func() {
			places <- struct{}{}
			defer func() { <-places }()
			start := time.Now()
			text, err := e.run()
			if failures[i] = err; err != nil {
				return
			}
			remember(filepath.Join("proofs", e.fingerprint()), fmt.Sprintf("%.1f", time.Since(start).Seconds()))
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
	fmt.Printf("%d proven\n", len(all)-len(bad))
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
		text, err := e.test(overlay, pkg, tests[pkg])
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

func (e experiment) test(overlay, pkg string, tests []string) (string, error) {
	args := []string{"test", "-vet=off", "-ldflags=-w", "-count=1", "-failfast", "-timeout=3m", "-p=4", "-run=^(" + strings.Join(tests, "|") + ")$"}
	if e.docker() {
		args = append(args, "-tags=docker")
	}
	cmd := exec.Command("go", append(args, pkg)...)
	cmd.Env = append(os.Environ(), "GOFLAGS="+os.Getenv("GOFLAGS")+" -overlay="+overlay, "LUMI_E2E_RACE=off", "LUMI_TEST_PATIENCE=8s")
	out, err := cmd.CombinedOutput()
	text := string(out)
	switch {
	case strings.Contains(text, "no tests to run"):
		return "", fmt.Errorf("the gate does not run its test in %s; look at the build constraint of the file", pkg)
	case err == nil:
		return "", nil
	case strings.Contains(text, "[build failed]") || strings.Contains(text, "[setup failed]"):
		return "", fmt.Errorf("the broken code does not compile, which proves nothing; choose another edit\n%s", tail(text, 8))
	case strings.Contains(text, "panic: test timed out"):
		return "", fmt.Errorf("its test in %s hangs when the behaviour is broken; let it wait with rig.Eventually or patience.For and say what it waited for\n%s", pkg, tail(text, 8))
	case !strings.Contains(text, "--- FAIL"):
		return "", fmt.Errorf("the test did not fail by itself\n%s", tail(text, 15))
	}
	return text, nil
}
