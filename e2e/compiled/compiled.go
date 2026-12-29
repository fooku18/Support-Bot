package compiled

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

func Once(pkg string) func(testing.TB) string {
	build := sync.OnceValues(func() (string, error) { return compile(pkg) })
	return func(t testing.TB) string {
		t.Helper()
		binary, err := build()
		if err != nil {
			t.Fatal(err)
		}
		return binary
	}
}

func compile(pkg string) (string, error) {
	_, here, _, _ := runtime.Caller(0)
	if _, err := os.ReadDir(filepath.Join(filepath.Dir(here), "../..", pkg)); err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp("", "lumi-e2e-")
	if err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		return "", err
	}
	binary := filepath.Join(dir, "lumi")
	args := []string{"build", "-ldflags=-w", "-o", binary}
	if os.Getenv("LUMI_E2E_RACE") != "off" {
		args = append(args, "-race")
	}
	if out, err := exec.Command("go", append(args, "lumi/"+pkg)...).CombinedOutput(); err != nil {
		return "", fmt.Errorf("the program does not build: %w\n%s", err, out)
	}
	return binary, nil
}
