//go:build linux

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAgentsAreRemindedOfTheirIssueOnce(t *testing.T) {
	for _, client := range []string{".claude/settings.json", ".codex/hooks.json"} {
		var config struct {
			Hooks struct {
				Stop []struct{ Hooks []struct{ Command string } }
			}
		}
		raw, err := os.ReadFile("../../" + client)
		if err != nil || json.Unmarshal(raw, &config) != nil {
			t.Fatal(client, err)
		}
		dir := t.TempDir()
		sh := func(command, input string) string {
			t.Helper()
			cmd := exec.Command("sh", "-c", command)
			cmd.Dir, cmd.Stdin, cmd.Env = dir, strings.NewReader(input), append(os.Environ(), "CLAUDE_PROJECT_DIR="+dir)
			out, err := cmd.Output()
			if err != nil {
				t.Fatalf("%s: %v", command, err)
			}
			return string(out)
		}
		hook, err := filepath.Abs("../../.agents/hooks")
		if err != nil {
			t.Fatal(err)
		}
		sh(`git init -q -b main . && git config user.name a && git config user.email a@example.com && mkdir .agents && echo .agents > .git/info/exclude && ln -s "`+hook+`" .agents/hooks &&
			git commit -q --allow-empty -m first && git update-ref refs/remotes/origin/main HEAD`, "")
		stop := func(input string) string { return sh(config.Hooks.Stop[0].Hooks[0].Command, input) }
		for _, step := range []struct{ do, input, issue string }{
			{"echo work > a", "{}", ""},
			{"git checkout -q -b kau-5-topic && rm a", "{}", ""},
			{"echo work > a", `{"stop_hook_active": true}`, ""},
			{"", `{"stop_hook_active": false}`, "KAU-5"},
			{"", "{}", ""},
			{"git add a && git commit -q -m work", "{}", "KAU-5"},
			{"", "{}", ""},
			{"git checkout -q -b somebody/KAU-7", "{}", "KAU-7"},
		} {
			sh(step.do, "")
			var answer struct{ Decision, Reason string }
			got := stop(step.input)
			if got != "" && json.Unmarshal([]byte(got), &answer) != nil {
				t.Fatalf("%s: no JSON: %s", client, got)
			}
			if (answer.Decision == "block") != (step.issue != "") || !strings.Contains(answer.Reason, step.issue) {
				t.Errorf("%s after %q: %q, want %q", client, step.do, got, step.issue)
			}
		}
	}
}
