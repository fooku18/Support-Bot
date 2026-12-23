//go:build linux

package daemon

import (
	"context"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/sandbox"
)

const (
	longestRule = 8000
	mostRules   = 24_000
)

var (
	ruleFile = regexp.MustCompile(`(^|/)(AGENTS\.md|CLAUDE\.md)$|^CONTRIBUTING\.md$|(^|/)\.claude/rules/.`)
	pathsKey = regexp.MustCompile(`(?m)^paths:[ \t]*(.*)$`)
)

func (d *Daemon) rules(ctx context.Context, in sandbox.RulesFor) (sandbox.Rules, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return sandbox.Rules{}, err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	var out sandbox.Rules
	total, counts := 0, len(in.Files) == 0
	for _, file := range c.rules {
		scope := path.Dir(file)
		if at := strings.Index("/"+file, "/.claude/rules/"); at >= 0 {
			scope = path.Clean(file[:at])
		}
		near := slices.DeleteFunc(append([]string{rel}, in.Files...), func(f string) bool { return scope != "." && !strings.HasPrefix(f+"/", scope+"/") })
		once := shown{file, in.Reader}
		if counts && c.shown[once] || len(near) == 0 {
			continue
		}
		raw, err := d.git(ctx, c, nil, "cat-file", "blob", c.base+":"+file)
		if err != nil {
			continue
		}
		text := string(raw)
		if strings.Contains(file, ".claude/rules/") && !slices.ContainsFunc(near, func(f string) bool { return applies(text, strings.TrimPrefix(strings.TrimPrefix(f, scope), "/")) }) {
			continue
		}
		if counts {
			c.shown[once] = true
		}
		if len(text) > longestRule {
			text = strings.ToValidUTF8(text[:longestRule], "") + fmt.Sprintf("\n[cut: read the rest with read_file %s/%s]", c.name, file)
		}
		if slices.ContainsFunc(out.Rules, func(r sandbox.Rule) bool { return r.Text == text }) || strings.TrimSpace(text) == "" {
			continue
		}
		if total += len(text); total > mostRules {
			text = "[not shown for its size: read it with read_file]"
		}
		out.Rules = append(out.Rules, sandbox.Rule{Path: c.name + "/" + file, Text: text})
	}
	return out, nil
}

func applies(rule, file string) bool {
	if !strings.HasPrefix(rule, "---\n") {
		return true
	}
	head, _, closed := strings.Cut(rule[4:], "\n---")
	found := pathsKey.FindStringSubmatchIndex(head)
	if !closed || found == nil {
		return true
	}
	given := []string{head[found[2]:found[3]]}
	if strings.TrimSpace(given[0]) == "" {
		given = nil
		for line := range strings.Lines(head[found[1]:]) {
			line = strings.TrimSpace(line)
			if item, ok := strings.CutPrefix(line, "- "); ok {
				given = append(given, item)
			} else if line != "" {
				break
			}
		}
	} else if list := strings.TrimSpace(given[0]); strings.HasPrefix(list, "[") && strings.HasSuffix(list, "]") {
		given = strings.Split(list[1:len(list)-1], ",")
	}
	if file == "." || len(given) == 0 {
		return len(given) == 0
	}
	return slices.ContainsFunc(given, func(p string) bool {
		pattern, err := glob(strings.Trim(strings.TrimSpace(p), `"'`))
		return err != nil || pattern.MatchString(file)
	})
}
