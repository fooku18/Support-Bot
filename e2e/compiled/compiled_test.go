package compiled_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestATestIsBuiltFromTheProgramItStarts(t *testing.T) {
	t.Parallel()
	needs := func(pkg string) []string {
		if _, err := os.ReadDir(filepath.Join("../..", pkg)); err != nil {
			t.Fatal(err)
		}
		list := exec.Command("go", "list", "-deps", "lumi/"+pkg)
		list.Env = append(os.Environ(), "GOOS=linux")
		out, err := list.Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.Fields(string(out))
	}
	for program, starter := range map[string]string{"cmd/lumi": "e2e/program", "e2e/boxes/sandbox": "e2e/boxes"} {
		known := needs(starter)
		for _, pkg := range needs(program) {
			if strings.HasPrefix(pkg, "lumi/") && pkg != "lumi/"+program && !slices.Contains(known, pkg) {
				t.Errorf("%s uses %s; import it in %s too, or the gate keeps the old results of the tests that start %s when it changes", program, pkg, starter, program)
			}
		}
	}
}
