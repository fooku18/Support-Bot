package coding

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"path"
	"regexp"
	"strings"

	"lumi/internal/run"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

type composeInput struct {
	Project   string   `json:"project"`
	Files     []string `json:"files"`
	Directory string   `json:"directory"`
	Profiles  []string `json:"profiles"`
}

var unfitStack = regexp.MustCompile(`[^a-z0-9_-]+`)

func stackName(checkout string) string {
	sum := sha256.Sum256([]byte(checkout))
	name := strings.TrimLeft(unfitStack.ReplaceAllString(strings.ToLower(checkout), "-"), "-_")
	return cmp.Or(name[:min(len(name), 54)], "stack") + "-" + hex.EncodeToString(sum[:4])
}

func quoted(word string) string { return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'" }

func (one *session) compose(ctx context.Context, r tool.Request, in composeInput, what, action string) (string, error) {
	c, dir, err := one.directory(commandInput{Project: in.Project, Cwd: in.Directory})
	if err != nil {
		return "", err
	}
	words := []string{"docker compose -p", stackName(c.Name)}
	for _, file := range in.Files {
		words = append(words, "-f", quoted(path.Join(sandbox.Root, c.Name, file)))
	}
	for _, profile := range in.Profiles {
		words = append(words, "--profile", quoted(profile))
	}
	f, err := one.perform(ctx, r, sandbox.Start{Text: strings.Join(append(words, action), " "), Dir: dir, Seconds: within(r, run.WithSandbox.Work)})
	if err != nil {
		return "", err
	}
	return one.report(what+" (project "+stackName(c.Name)+")", c, f), nil
}

func (s *Service) composeUp(ctx context.Context, r tool.Request, one *session, in composeInput) (string, error) {
	return one.compose(ctx, r, in, "docker compose up", "up -d --build --remove-orphans")
}

func (s *Service) composeDown(ctx context.Context, r tool.Request, one *session, in composeInput) (string, error) {
	return one.compose(ctx, r, in, "docker compose down", "down --remove-orphans")
}
