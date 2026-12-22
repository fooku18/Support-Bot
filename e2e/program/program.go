package program

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	_ "lumi/internal/app"
	_ "lumi/internal/sandbox/daemon"
	_ "lumi/internal/sandbox/shim"
)

var (
	build  sync.Once
	binary string
	broken error
)

func Build(t testing.TB) string {
	t.Helper()
	build.Do(func() { binary, broken = compile() })
	if broken != nil {
		t.Fatal(broken)
	}
	return binary
}

func compile() (string, error) {
	_, here, _, _ := runtime.Caller(0)
	if _, err := os.ReadFile(filepath.Join(filepath.Dir(here), "../../cmd/lumi/main.go")); err != nil {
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
	if out, err := exec.Command("go", append(args, "lumi/cmd/lumi")...).CombinedOutput(); err != nil {
		return "", fmt.Errorf("build: %w\n%s", err, out)
	}
	return binary, nil
}
