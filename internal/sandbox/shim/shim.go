package shim

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	sshCommand = "ssh -o BatchMode=yes -o ConnectTimeout=5"
	missing    = "docker is not installed in this sandbox"
)

func Run(name string, args []string) (int, error) {
	if name == "docker-compose" {
		args = append([]string{"compose"}, args...)
	}
	real, err := realDocker()
	if err != nil {
		return 127, err
	}
	shared := sharedRepositories()
	if call, changes := composeCall(args); changes {
		return call.run(real, Setting{Env: passedOn(shared), Shared: shared})
	}
	var extra addition
	for _, pair := range pairs(passedOn(shared)) {
		if strings.HasPrefix(pair, "GIT_") || strings.HasPrefix(pair, "GOPRIVATE=") {
			extra.container = append(extra.container, "-e", pair)
		}
		if strings.HasPrefix(pair, "GOPRIVATE=") {
			extra.build = append(extra.build, "--build-arg", pair)
		}
	}
	if shared != "" {
		extra.container = append(extra.container, "--mount", "type=bind,source="+shared+",target="+shared+",readonly")
	}
	return passing(exec.Command(real, extra.apply(args)...))
}

func realDocker() (string, error) {
	own, _ := os.Executable()
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		at := filepath.Join(dir, "docker")
		target, err := filepath.EvalSymlinks(at)
		if err == nil && target != own {
			return at, nil
		}
	}
	return "", errors.New(missing)
}

func sharedRepositories() string {
	dir := filepath.Dir(os.Getenv("GIT_CONFIG_GLOBAL"))
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if e.IsDir() {
			return dir
		}
	}
	return ""
}

func passedOn(shared string) map[string]string {
	env := map[string]string{"NODE_USE_ENV_PROXY": "1", "NX_NATIVE_COMMAND_RUNNER": "false", "NX_TUI": "false"}
	for _, name := range []string{"HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "GOPRIVATE"} {
		if value := os.Getenv(name); value != "" {
			env[name] = value
		}
	}
	if shared != "" {
		env["GIT_CONFIG_GLOBAL"], env["GIT_SSH_COMMAND"] = os.Getenv("GIT_CONFIG_GLOBAL"), sshCommand
	}
	return env
}

func pairs(env map[string]string) (out []string) {
	for name, value := range env {
		out = append(out, name+"="+value)
	}
	return out
}

func passing(cmd *exec.Cmd) (int, error) {
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	err := cmd.Run()
	if exit, ok := errors.AsType[*exec.ExitError](err); ok {
		return max(exit.ExitCode(), 1), nil
	}
	return 0, err
}

func (c composing) run(real string, set Setting) (int, error) {
	resolving := exec.Command(real, c.asking("--profile", "*", "config", "--format", "json")...)
	var out bytes.Buffer
	resolving.Stdout, resolving.Stderr = &out, os.Stderr
	if err := resolving.Run(); err != nil {
		if exit, ok := errors.AsType[*exec.ExitError](err); ok {
			return max(exit.ExitCode(), 1), nil
		}
		return 1, err
	}
	var config object
	if err := json.Unmarshal(out.Bytes(), &config); err != nil {
		return 1, fmt.Errorf("docker compose config gives no JSON: %w", err)
	}
	active, _ := exec.Command(real, c.asking("config", "--services")...).Output()
	before := declared(config, strings.Fields(string(active)))
	joinSandbox(config, set)
	raw, err := json.Marshal(config)
	if err != nil {
		return 1, err
	}
	file, err := os.CreateTemp("", "compose-*.json")
	if err != nil {
		return 1, err
	}
	defer os.Remove(file.Name())
	if _, err := file.Write(raw); err != nil {
		return 1, errors.Join(err, file.Close())
	}
	if err := file.Close(); err != nil {
		return 1, err
	}
	project := text(config["name"])
	dir, err := os.Getwd()
	if err != nil {
		return 1, err
	}
	fresh := len(containers(real, project)) == 0
	if fresh && c.command == "up" {
		for _, line := range taken(before) {
			fmt.Fprintln(os.Stderr, line)
		}
	}
	code, err := passing(exec.Command(real, c.resolved(project, file.Name(), dir)...))
	if err == nil && c.detached() {
		if ids := containers(real, project); len(ids) > 0 {
			raw, _ := exec.Command(real, append([]string{"inspect"}, ids...)...).Output()
			if now, err := running(raw, before); err == nil {
				fmt.Print(report(now))
			}
		}
	}
	return code, err
}

func containers(real, project string) []string {
	out, _ := exec.Command(real, "ps", "--all", "--quiet", "--no-trunc", "--filter", "label=com.docker.compose.project="+project).Output()
	return strings.Fields(string(out))
}
