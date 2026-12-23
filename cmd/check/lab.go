package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

const (
	labNetwork  = "lumi-check"
	labPostgres = "lumi-check-postgres"
	postgres    = "postgres:17-bookworm"
	databaseURL = "postgres://postgres:postgres@" + labPostgres + ":5432/postgres?sslmode=disable"
	labSandbox  = "lumi-check-sandbox"
	sandboxFile = "deploy/sandbox/Dockerfile"
)

func goImage() string { return "golang:" + strings.TrimPrefix(runtime.Version(), "go") + "-bookworm" }

func sandboxImage() string {
	text, _ := os.ReadFile(sandboxFile)
	sum := sha256.Sum256(text)
	return labSandbox + ":" + hex.EncodeToString(sum[:6])
}

func buildSandboxImage() error {
	image := sandboxImage()
	if _, err := command("docker", "image", "inspect", image); err == nil {
		return nil
	}
	fmt.Println("     building the image of the sandbox once, which takes some minutes")
	if out, err := command("docker", "build", "--quiet", "-f", sandboxFile, "--target", "tools", "-t", image, "."); err != nil {
		return fmt.Errorf("the image of the sandbox does not build: %s", tail(out, 40))
	}
	return nil
}

func startLab() error { return errors.Join(startPostgres(), buildSandboxImage()) }

func startPostgres() error {
	if out, err := command("docker", "version", "--format", "{{.Server.Os}}"); err != nil {
		return fmt.Errorf("start Docker; `docker version` answers: %s", out)
	}
	if _, err := command("docker", "network", "inspect", labNetwork); err != nil {
		if out, err := command("docker", "network", "create", labNetwork); err != nil && !strings.Contains(out, "already exists") {
			return errors.New(out)
		}
	}
	state, _ := command("docker", "inspect", "-f", "{{.State.Running}}", labPostgres)
	if strings.TrimSpace(state) != "true" {
		command("docker", "rm", "-f", labPostgres)
		if out, err := command("docker", "run", "-d", "--name", labPostgres, "--network", labNetwork, "-p", "127.0.0.1:54329:5432",
			"--tmpfs", "/var/lib/postgresql/data:size=2g", "-e", "POSTGRES_PASSWORD=postgres", postgres,
			"-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off", "-c", "max_connections=1000"); err != nil && !strings.Contains(out, "already in use") {
			return errors.New(out)
		}
	}
	deadline := time.Now().Add(time.Minute)
	for {
		out, err := command("docker", "exec", labPostgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", "select 1")
		if err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("PostgreSQL did not start: %s", out)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func stopLab() error {
	command("docker", "rm", "-f", labPostgres)
	command("docker", "network", "rm", labNetwork)
	for _, left := range []struct{ list, remove []string }{
		{[]string{"ps", "-aq", "--filter", "label=lumi.check"}, []string{"rm", "-fv"}},
		{[]string{"network", "ls", "-q", "--filter", "label=lumi.check"}, []string{"network", "rm"}},
		{[]string{"image", "ls", "-q", "--filter", "label=lumi.check"}, []string{"image", "rm", "-f"}},
		{[]string{"image", "ls", "-q", labSandbox}, []string{"image", "rm", "-f"}},
	} {
		ids, _ := command("docker", left.list...)
		for id := range strings.FieldsSeq(ids) {
			command("docker", append(left.remove, id)...)
		}
	}
	return nil
}

const copySources = "set -e; tar -C /src --exclude=./.git --exclude=./apps --exclude=node_modules -cf - . | tar -C /work -xf -; set +e\n"

func inContainer(mounts []string, script string) *exec.Cmd {
	root, _ := os.Getwd()
	args := []string{
		"run", "--rm", "--init", "--network", labNetwork,
		"-v", root + ":/src:ro",
		"-v", "lumi-check-build:/root/.cache/go-build",
		"-v", "lumi-check-modules:/go/pkg/mod",
		"-v", "//var/run/docker.sock:/var/run/docker.sock",
		"-e", "LUMI_TEST_DATABASE_URL=" + databaseURL,
		"-e", "LUMI_TEST_SANDBOX_IMAGE=" + sandboxImage(),
		"-e", "GOFLAGS=-buildvcs=false",
		"-e", "LUMI_CHAOS",
		"--tmpfs", "/work:exec",
		"-w", "/work",
	}
	for _, m := range mounts {
		args = append(args, "-v", m)
	}
	return exec.Command("docker", append(args, goImage(), "bash", "-c", copySources+script)...)
}

type event struct {
	Action, Package, Test, Output string
	ImportPath                    string
}

func testArgs(args []string) ([]string, string) {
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
	return pkgs, name
}

func runTests(pkgs []string, name string) error {
	if err := startLab(); err != nil {
		return err
	}
	script := "go test -race -json -timeout 10m"
	if name != "" {
		script += " -count=1 -run '" + strings.ReplaceAll(name, "'", "") + "'"
	}
	cmd := inContainer(nil, script+" "+strings.Join(pkgs, " "))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	output := map[string]*strings.Builder{}
	var order, bad []string
	passed := 0
	scan := bufio.NewScanner(stdout)
	scan.Buffer(nil, 16<<20)
	for scan.Scan() {
		var e event
		if json.Unmarshal(scan.Bytes(), &e) != nil {
			stderr.Write(append(scan.Bytes(), '\n'))
			continue
		}
		key := e.Package + e.ImportPath + " " + e.Test
		if output[key] == nil {
			output[key] = &strings.Builder{}
		}
		switch e.Action {
		case "output", "build-output":
			output[key].WriteString(e.Output)
		case "pass":
			if e.Test != "" {
				passed++
			}
		case "fail", "build-fail":
			order = append(order, key)
		case "skip":
			if e.Test != "" && !strings.HasPrefix(e.Test, "TestBaseline") {
				bad = append(bad, key+" was skipped; a skipped test proves nothing\n"+tail(output[key].String(), 5))
			}
		}
	}
	waitErr := cmd.Wait()
	for _, key := range order {
		if text := tail(output[key].String(), 60); text != "" {
			bad = append(bad, "--- "+key+"\n"+text)
		}
	}
	if waitErr != nil && len(bad) == 0 {
		bad = append(bad, tail(stderr.String(), 60))
	}
	if len(bad) > 0 {
		bad = append(bad, "run one test again: go run ./cmd/check test ./internal/run -run TestName")
		return errors.New(strings.Join(bad, "\n"))
	}
	fmt.Printf("     %d tests\n", passed)
	return nil
}

func tail(s string, lines int) string {
	list := strings.Split(strings.TrimSpace(s), "\n")
	if len(list) > lines {
		list = append([]string{fmt.Sprintf("… %d lines before", len(list)-lines)}, list[len(list)-lines:]...)
	}
	return strings.TrimSpace(strings.Join(list, "\n"))
}
