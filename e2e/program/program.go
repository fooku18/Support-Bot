package program

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

var (
	build  sync.Once
	binary string
	broken error
)

func Build(t testing.TB) string {
	t.Helper()
	build.Do(func() {
		dir, err := os.MkdirTemp("", "lumi-e2e-")
		if err != nil {
			broken = err
			return
		}
		broken = os.Chmod(dir, 0o755)
		binary = filepath.Join(dir, "lumi")
		args := []string{"build", "-ldflags=-w", "-o", binary}
		if os.Getenv("LUMI_E2E_RACE") != "off" {
			args = append(args, "-race")
		}
		if out, err := exec.Command("go", append(args, "lumi/cmd/lumi")...).CombinedOutput(); err != nil {
			broken = fmt.Errorf("build: %w\n%s", err, out)
		}
	})
	if broken != nil {
		t.Fatal(broken)
	}
	return binary
}
