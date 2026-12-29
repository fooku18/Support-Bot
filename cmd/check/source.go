package main

import (
	"bytes"
	"errors"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const maxLines = 600

var (
	packages  = []string{"./cmd/...", "./internal/...", "./e2e/..."}
	directive = regexp.MustCompile(`^//(go:|line |export |nolint|\s*Code generated )`)
)

func goFiles() ([]string, error) {
	var out []string
	for _, dir := range []string{"cmd", "internal", "e2e"} {
		err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() && d.Name() == "testdata" {
				return filepath.SkipDir
			}
			if !d.IsDir() && strings.HasSuffix(path, ".go") {
				out = append(out, filepath.ToSlash(path))
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func checkFormat() error {
	files, err := goFiles()
	if err != nil {
		return err
	}
	var bad []string
	for _, f := range files {
		src, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		src = bytes.ReplaceAll(src, []byte("\r\n"), []byte("\n"))
		want, err := format.Source(src)
		if err != nil {
			bad = append(bad, fmt.Sprintf("%s: does not parse: %v", f, err))
			continue
		}
		if !bytes.Equal(src, want) {
			bad = append(bad, f+": run `gofmt -w "+f+"`")
		}
		if lines := bytes.Count(src, []byte("\n")); lines > maxLines && !strings.HasSuffix(f, "_test.go") {
			bad = append(bad, fmt.Sprintf("%s: %d lines, at most %d; split it by responsibility", f, lines, maxLines))
		}
		bad = append(bad, comments(f, src)...)
	}
	return problems(bad)
}

func comments(name string, src []byte) []string {
	set := token.NewFileSet()
	file, err := parser.ParseFile(set, name, src, parser.ParseComments)
	if err != nil {
		return nil
	}
	var bad []string
	for _, group := range file.Comments {
		for _, c := range group.List {
			if !directive.MatchString(c.Text) {
				bad = append(bad, fmt.Sprintf("%s:%d: remove the comment; a name, a test or the spec says it", name, set.Position(c.Pos()).Line))
			}
		}
	}
	return bad
}

func checkLint() error {
	if out, err := forLinux("go", append([]string{"vet", "-tags=docker"}, packages...)...); err != nil {
		return fmt.Errorf("go vet:\n%s", out)
	}
	if out, err := forLinux("staticcheck", append([]string{"-tags=docker"}, packages...)...); err != nil {
		return fmt.Errorf("staticcheck (explain a code with `go tool staticcheck -explain SA1000`):\n%s", out)
	}
	return nil
}

func forLinux(name string, args ...string) (string, error) {
	file := name
	if name != "go" {
		path, err := exec.Command("go", "tool", "-n", name).Output()
		if err != nil {
			var said []byte
			if ended, ok := errors.AsType[*exec.ExitError](err); ok {
				said = ended.Stderr
			}
			return fmt.Sprintf("%sgo tool -n %s: %v", said, name, err), err
		}
		file = strings.TrimSpace(string(path))
	}
	cmd := exec.Command(file, args...)
	cmd.Env = append(os.Environ(), "GOOS=linux", "GOARCH=amd64", "CGO_ENABLED=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		out = fmt.Appendf(out, "\n%s: %v", name, err)
	}
	return strings.ReplaceAll(string(out), "\r\n", "\n"), err
}

func checkDeadCode() error {
	out, err := forLinux("deadcode", "-f", `{{range .Funcs}}{{println .Position .Name}}{{end}}`, "./cmd/...", "./internal/...")
	if err != nil {
		return fmt.Errorf("deadcode:\n%s", out)
	}
	var unused []string
	for line := range strings.Lines(filepath.ToSlash(out)) {
		file, _, _ := strings.Cut(line, ":")
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		if helper, err := isForTests(path.Dir(file)); err != nil {
			return err
		} else if !helper {
			unused = append(unused, line+": no command reaches this function; use it or delete it with its tests")
		}
	}
	return problems(unused)
}

func isForTests(dir string) (bool, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil {
		return false, err
	}
	for _, f := range files {
		file, err := parser.ParseFile(token.NewFileSet(), f, nil, parser.ImportsOnly)
		if err != nil {
			return false, err
		}
		if !strings.HasSuffix(f, "_test.go") && slices.ContainsFunc(file.Imports, func(i *ast.ImportSpec) bool { return i.Path.Value == `"testing"` }) {
			return true, nil
		}
	}
	return false, nil
}

func checkVulnerabilities() error {
	out, err := forLinux("govulncheck", "./cmd/...")
	if err == nil {
		return nil
	}
	var short []string
	for line := range strings.Lines(out) {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "Vulnerability #") || strings.HasPrefix(line, "Found in:") || strings.HasPrefix(line, "Fixed in:") {
			short = append(short, line)
		}
	}
	if len(short) == 0 {
		return fmt.Errorf("govulncheck:\n%s", out)
	}
	return fmt.Errorf("%s\nUpdate with `go get <module>@<fixed version>`; for the standard library `go get go@<fixed version>`", strings.Join(short, "\n"))
}

var (
	slackID    = regexp.MustCompile(`\b[TCUWGDB]0[A-Z0-9]{8,9}\b`)
	slackToken = regexp.MustCompile(`\bxox[a-z]-[0-9]{6,}|\bxapp-[0-9]-[A-Z0-9]{8,}`)
	otherToken = regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{20}\b|\bgh[ps]_[A-Za-z0-9]{36}\b|\bsk-ant-[a-z0-9-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----`)
	synthetic  = regexp.MustCompile(`E2E|0123|EXAMPLE|0000|1111|2222|3333`)
)

func trackedFiles(in ...string) ([]string, error) {
	out, err := command("git", append([]string{"ls-files", "--cached", "--others", "--exclude-standard"}, in...)...)
	if err != nil {
		return nil, fmt.Errorf("git ls-files:\n%s", out)
	}
	return strings.Split(strings.TrimSpace(out), "\n"), nil
}

func checkPublic() error {
	files, err := trackedFiles("cmd", "internal", "e2e", "specs", "docs", "deploy", "AGENTS.md", "README.md")
	if err != nil {
		return err
	}
	var bad []string
	for _, f := range files {
		src, err := os.ReadFile(f)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if bytes.IndexByte(src, 0) >= 0 {
			continue
		}
		for i, line := range bytes.Split(src, []byte("\n")) {
			for _, id := range slackID.FindAll(line, -1) {
				if !synthetic.Match(id) && bytes.ContainsAny(id[1:], "123456789") {
					bad = append(bad, fmt.Sprintf("%s:%d: %s looks like a real Slack ID; use a placeholder such as C0123456789", f, i+1, id))
				}
			}
			if slackToken.Match(line) || otherToken.Match(line) {
				bad = append(bad, fmt.Sprintf("%s:%d: looks like a credential; build a synthetic value at run time", f, i+1))
			}
		}
	}
	return problems(bad)
}

func problems(list []string) error {
	if len(list) == 0 {
		return nil
	}
	const most = 60
	if len(list) > most {
		list = append(list[:most:most], fmt.Sprintf("… and %d more", len(list)-most))
	}
	return errors.New(strings.Join(list, "\n"))
}

func command(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.ReplaceAll(string(out), "\r\n", "\n"), err
}

func enclosingTest(file *ast.File, pos token.Pos) string {
	for _, d := range file.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok && fn.Pos() <= pos && pos < fn.End() {
			return fn.Name.Name
		}
	}
	return ""
}
