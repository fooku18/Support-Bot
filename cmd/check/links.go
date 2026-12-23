package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
)

var (
	link     = regexp.MustCompile(`\]\(([^)\s]+)\)`)
	heading  = regexp.MustCompile(`(?m)^#+ +(.+?)\r?$`)
	unnamed  = regexp.MustCompile(`[^\p{L}\p{N} _-]`)
	ownPages = []string{"AGENTS.md", "README.md", "docs/architecture.md", "docs/decisions.md", "docs/operations.md", "docs/cutover.md", "specs/*.md", ".agents/skills/*/SKILL.md"}
)

func checkLinks() error {
	files, err := trackedFiles(ownPages...)
	if err != nil {
		return err
	}
	known, err := readNames()
	if err != nil {
		return err
	}
	bad := known.unnamed
	for _, f := range files {
		text, err := os.ReadFile(f)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for i, line := range strings.Split(string(text), "\n") {
			for _, m := range link.FindAllStringSubmatch(line, -1) {
				if wrong := follow(f, m[1]); wrong != "" {
					bad = append(bad, fmt.Sprintf("%s:%d: %s %s", f, i+1, m[1], wrong))
				}
			}
			for _, wrong := range known.wrong(f, line) {
				bad = append(bad, fmt.Sprintf("%s:%d: %s", f, i+1, wrong))
			}
		}
	}
	return problems(bad)
}

func follow(from, to string) string {
	if strings.Contains(to, ":") {
		return ""
	}
	name, anchor, _ := strings.Cut(to, "#")
	file := from
	if name != "" {
		file = path.Join(path.Dir(from), name)
	}
	if _, err := os.Stat(file); err != nil {
		return "leads to " + file + ", which does not exist"
	}
	if anchor != "" && path.Ext(file) == ".md" && !slices.Contains(anchors(file), anchor) {
		return "names no heading of " + file
	}
	return ""
}

func anchors(file string) []string {
	text, _ := os.ReadFile(file)
	var out []string
	for _, m := range heading.FindAllStringSubmatch(string(text), -1) {
		out = append(out, strings.ReplaceAll(unnamed.ReplaceAllString(strings.ToLower(m[1]), ""), " ", "-"))
	}
	return out
}

var (
	cited     = regexp.MustCompile(`\b([A-Z]{3})-\d+\b`)
	decided   = regexp.MustCompile(`\bD\d{1,2}\b`)
	decision  = regexp.MustCompile(`(?m)^## (D\d+): `)
	quoted    = regexp.MustCompile("`([^`]+)`")
	codeName  = regexp.MustCompile(`[A-Za-z_]\w{2,}`)
	direct    = regexp.MustCompile(`(?m)^(?:require |\t)([a-z]\S+/\S+) v\S+\r?$`)
	version   = regexp.MustCompile(`/v\d+$`)
	namesCode = []string{"AGENTS.md", "docs/architecture.md"}
	madeUp    = []string{"TestName", "PREFIX", "KAU", "concurrently"}
)

type names struct {
	specs, prefixes map[string]string
	decisions       []string
	code            string
	unnamed         []string
}

func readNames() (n names, err error) {
	if n.specs, _, err = readSpecs(); err != nil {
		return n, err
	}
	n.prefixes = map[string]string{}
	for id, file := range n.specs {
		n.prefixes[id[:3]] = file
	}
	reasons, err := os.ReadFile("docs/decisions.md")
	if err != nil {
		return n, err
	}
	for _, m := range decision.FindAllStringSubmatch(string(reasons), -1) {
		n.decisions = append(n.decisions, m[1])
	}
	modules, err := os.ReadFile("go.mod")
	if err != nil {
		return n, err
	}
	for _, m := range direct.FindAllStringSubmatch(string(modules), -1) {
		name := version.ReplaceAllString(strings.TrimPrefix(m[1], "github.com/"), "")
		if !strings.Contains(string(reasons), name) {
			n.unnamed = append(n.unnamed, fmt.Sprintf("go.mod: docs/decisions.md does not say why %s is needed", m[1]))
		}
	}
	files, err := trackedFiles("cmd", "internal", "e2e", "deploy", "go.mod", "boundaries.json")
	if err != nil {
		return n, err
	}
	var code strings.Builder
	for _, f := range files {
		text, err := os.ReadFile(f)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return n, err
		}
		code.WriteString(f + "\n")
		code.Write(text)
	}
	n.code = code.String()
	return n, nil
}

func (n names) wrong(file, line string) (out []string) {
	for _, m := range cited.FindAllStringSubmatch(line, -1) {
		if spec := n.prefixes[m[1]]; spec != "" && n.specs[m[0]] == "" {
			out = append(out, fmt.Sprintf("%s is not in %s; name the requirement that holds now", m[0], spec))
		}
	}
	for _, id := range decided.FindAllString(line, -1) {
		if !slices.Contains(n.decisions, id) {
			out = append(out, id+" is no decision in docs/decisions.md")
		}
	}
	if !slices.Contains(namesCode, file) {
		return out
	}
	for _, span := range quoted.FindAllStringSubmatch(line, -1) {
		for _, name := range codeName.FindAllString(span[1], -1) {
			if !strings.Contains(n.code, name) && !slices.Contains(madeUp, name) {
				out = append(out, fmt.Sprintf("`%s` occurs in no code; name what does this now", name))
			}
		}
	}
	return out
}
