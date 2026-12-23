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
	unbuilt  = regexp.MustCompile(`(?m)^\|.*\]\((\S+\.md)\).*\| todo \|`)
	ownPages = []string{"AGENTS.md", "README.md", "docs/architecture.md", "docs/decisions.md", "docs/operations.md", "docs/cutover.md", "specs/*.md"}
)

func checkLinks() error {
	files, err := trackedFiles(ownPages...)
	if err != nil {
		return err
	}
	capabilities, err := os.ReadFile("specs/README.md")
	if err != nil {
		return err
	}
	var planned []string
	for _, m := range unbuilt.FindAllStringSubmatch(string(capabilities), -1) {
		planned = append(planned, "specs/"+m[1])
	}
	var bad []string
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
				if wrong := follow(f, m[1], planned); wrong != "" {
					bad = append(bad, fmt.Sprintf("%s:%d: %s %s", f, i+1, m[1], wrong))
				}
			}
		}
	}
	return problems(bad)
}

func follow(from, to string, planned []string) string {
	if strings.Contains(to, ":") {
		return ""
	}
	name, anchor, _ := strings.Cut(to, "#")
	file := from
	if name != "" {
		file = path.Join(path.Dir(from), name)
	}
	if slices.Contains(planned, file) {
		return ""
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
