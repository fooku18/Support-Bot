package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func fingerprint(p proof, claims []claim) string {
	h := sha256.New()
	json.NewEncoder(h).Encode(p)
	json.NewEncoder(h).Encode(claims)
	dirs := []string{path.Dir(p.File)}
	for _, c := range claims {
		dirs = append(dirs, strings.TrimPrefix(c.Package, "./"))
	}
	slices.Sort(dirs)
	for _, dir := range slices.Compact(dirs) {
		files, _ := os.ReadDir(dir)
		for _, f := range files {
			name := filepath.Join(dir, f.Name())
			if src, err := os.Open(name); err == nil && !f.IsDir() {
				io.WriteString(h, filepath.ToSlash(name))
				io.Copy(h, src)
				src.Close()
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

const slowProof = 20

func cacheFile() string {
	dir, err := os.UserCacheDir()
	if err != nil {
		dir = os.TempDir()
	}
	return filepath.Join(dir, "lumi-check", "proofs.json")
}

func loadCache() map[string]string {
	out := map[string]string{}
	if raw, err := os.ReadFile(cacheFile()); err == nil {
		json.Unmarshal(raw, &out)
	}
	return out
}

func saveCache(cache map[string]string) {
	raw, _ := json.Marshal(cache)
	os.MkdirAll(filepath.Dir(cacheFile()), 0o755)
	os.WriteFile(cacheFile(), raw, 0o644)
}

func proveChanged() error {
	proofs, err := readProofs()
	if err != nil {
		return err
	}
	claims, err := readClaims()
	if err != nil {
		return err
	}
	cache := loadCache()
	var ids []string
	for id, p := range proofs {
		if cache[id] != fingerprint(p, claims[id]) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		fmt.Println("     no proof changed")
		return nil
	}
	slices.SortFunc(ids, byNumber)
	return replay(ids, false)
}

func prove(ids []string) error { return replay(ids, len(ids) > 0) }

func replay(ids []string, explain bool) error {
	proofs, err := readProofs()
	if err != nil {
		return err
	}
	claims, err := readClaims()
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		ids = slices.SortedFunc(maps.Keys(proofs), byNumber)
	}
	if len(ids) == 0 {
		return nil
	}
	if err := startPostgres(); err != nil {
		return err
	}
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "lumi-prove-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	var script strings.Builder
	script.WriteString("set -u\nprove() {\n" +
		"  local from=$SECONDS\n" +
		"  if GOFLAGS=\"$GOFLAGS -overlay=/proofs/$1/overlay.json\" LUMI_E2E_RACE=off LUMI_TEST_PATIENCE=8s go test -vet=off -ldflags=-w -count=1 -timeout 5m -run \"$3\" ${2//,/ } >/results/$1.log 2>&1; then echo passed >/results/$1; else echo failed >/results/$1; fi\n  echo $((SECONDS-from)) >/results/$1.seconds\n}\nexport -f prove\n" +
		"cat /proofs/list | xargs -P \"$(( $(nproc) / 2 + 1 ))\" -L 1 bash -c 'prove \"$1\" \"$2\" \"$3\"' _\n")
	var list strings.Builder
	var bad []string
	cache := loadCache()
	expected := map[string]string{}
	for _, id := range ids {
		p, ok := proofs[id]
		if !ok || len(claims[id]) == 0 {
			bad = append(bad, fmt.Sprintf("%s: needs a test with spec.Covers and an entry in specs/proofs", id))
			continue
		}
		broken, err := p.apply()
		if err != nil {
			bad = append(bad, fmt.Sprintf("%s: %v", id, err))
			continue
		}
		home := filepath.Join(dir, "proofs", id)
		if err := os.MkdirAll(home, 0o755); err != nil {
			return err
		}
		overlay, _ := json.Marshal(map[string]any{"Replace": map[string]string{"/work/" + p.File: "/proofs/" + id + "/broken.go"}})
		if err := errors.Join(os.WriteFile(filepath.Join(home, "broken.go"), []byte(broken), 0o644), os.WriteFile(filepath.Join(home, "overlay.json"), overlay, 0o644)); err != nil {
			return err
		}
		var pkgs, tests []string
		for _, c := range claims[id] {
			pkgs, tests = append(pkgs, c.Package), append(tests, c.Test)
		}
		slices.Sort(pkgs)
		slices.Sort(tests)
		fmt.Fprintf(&list, "%s %s ^(%s)$\n", id, strings.Join(slices.Compact(pkgs), ","), strings.Join(slices.Compact(tests), "|"))
		expected[id] = p.Break
	}
	if err := errors.Join(os.MkdirAll(filepath.Join(dir, "proofs"), 0o755), os.MkdirAll(filepath.Join(dir, "results"), 0o777), os.WriteFile(filepath.Join(dir, "proofs", "list"), []byte(quoteLines(list.String())), 0o644)); err != nil {
		return err
	}
	if list.Len() > 0 {
		cmd := inContainer([]string{filepath.Join(dir, "proofs") + ":/proofs:ro", filepath.Join(dir, "results") + ":/results"}, script.String())
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("%v\n%s", err, tail(string(out), 40))
		}
	}
	for _, id := range slices.SortedFunc(maps.Keys(expected), byNumber) {
		result, _ := os.ReadFile(filepath.Join(dir, "results", id))
		log, _ := os.ReadFile(filepath.Join(dir, "results", id+".log"))
		text := string(log)
		switch {
		case strings.TrimSpace(string(result)) == "passed" && strings.Contains(text, "no tests to run"):
			bad = append(bad, id+": its test does not run on Linux")
		case strings.TrimSpace(string(result)) == "passed":
			bad = append(bad, fmt.Sprintf("%s: its test still passes with the behaviour broken (%s); strengthen the test", id, expected[id]))
		case strings.Contains(text, "[build failed]") || strings.Contains(text, "[setup failed]"):
			bad = append(bad, fmt.Sprintf("%s: the broken code does not compile, which proves nothing\n%s", id, tail(text, 8)))
		case !strings.Contains(text, "--- FAIL"):
			bad = append(bad, fmt.Sprintf("%s: the test did not fail by itself\n%s", id, tail(text, 15)))
		default:
			cache[id] = fingerprint(proofs[id], claims[id])
			if !explain {
				continue
			}
			fmt.Printf("%s fails as it should when broken (%s):\n%s\n", id, expected[id], indent(tail(text, 12)))
		}
	}
	for id := range expected {
		took, _ := os.ReadFile(filepath.Join(dir, "results", id+".seconds"))
		if seconds, _ := strconv.Atoi(strings.TrimSpace(string(took))); seconds > slowProof {
			fmt.Printf("     note: the proof of %s takes %ds; let its test fail sooner\n", id, seconds)
		}
	}
	saveCache(cache)
	if len(bad) == 0 && !explain {
		fmt.Printf("     %d requirements proven\n", len(expected))
	}
	return problems(bad)
}

func quoteLines(list string) string {
	var out strings.Builder
	for _, line := range strings.Split(strings.TrimSpace(list), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, " ", 3)
		fmt.Fprintf(&out, "%s %s \"%s\"\n", parts[0], parts[1], parts[2])
	}
	return out.String()
}
