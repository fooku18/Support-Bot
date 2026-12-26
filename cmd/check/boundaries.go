package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type boundaries struct {
	Layers []layer             `json:"layers"`
	Only   map[string][]string `json:"only"`
	Banned map[string]banned   `json:"banned"`
	Tables map[string][]string `json:"tables"`
}

type layer struct {
	Owns     string   `json:"owns"`
	Packages []string `json:"packages"`
}

type banned struct {
	Except []string `json:"except"`
	Use    string   `json:"use"`
}

var writesToSlack = regexp.MustCompile(`\b(?:chat\.(?:post|update|delete|schedule|meMessage|unfurl|\w+Stream)|(?:reactions|pins|bookmarks)\.(?:add|edit|remove)|views\.(?:open|push|publish|update)|files\.(?:upload|getUpload|completeUpload|delete)|assistant\.threads\.set|conversations\.(?:join|leave|invite|kick|create|open|archive|rename|set))\w*`)

func checkBoundaries() error {
	data, err := os.ReadFile("boundaries.json")
	if err != nil {
		return err
	}
	var b boundaries
	if err := json.Unmarshal(data, &b); err != nil {
		return fmt.Errorf("boundaries.json: %w", err)
	}
	files, err := goFiles()
	if err != nil {
		return err
	}
	var bad []string
	wrote := writers{}
	for _, f := range files {
		pkg := path.Dir(f)
		if strings.HasSuffix(f, "_test.go") || !strings.HasPrefix(pkg, "internal/") {
			continue
		}
		from := b.layer(pkg)
		if from < 0 {
			bad = append(bad, fmt.Sprintf("%s: %s has no layer; add it to boundaries.json at the lowest layer above its imports", f, pkg))
			continue
		}
		set := token.NewFileSet()
		file, err := parser.ParseFile(set, f, nil, 0)
		if err != nil {
			return err
		}
		wrote.add(pkg, file)
		line := func(n ast.Node) string { return fmt.Sprintf("%s:%d", f, set.Position(n.Pos()).Line) }
		only := func(who []string, at ast.Node, what string) {
			if !matches(who, pkg) {
				bad = append(bad, fmt.Sprintf("%s: only %s may use %s", line(at), strings.Join(who, ", "), what))
			}
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.SelectorExpr:
				if who, ok := b.Only[n.Sel.Name]; ok {
					only(who, n, n.Sel.Name)
				}
			case *ast.BasicLit:
				if method := writesToSlack.FindString(n.Value); method != "" {
					only([]string{"internal/slackapi/write"}, n, method+", which access.Guard calls for the others")
				}
			}
			return true
		})
		for _, imp := range file.Imports {
			name, _ := strconv.Unquote(imp.Path.Value)
			at := line(imp)
			if rule, ok := b.Banned[name]; ok && !matches(rule.Except, pkg) {
				bad = append(bad, fmt.Sprintf("%s: %s is not allowed here; %s", at, name, rule.Use))
			}
			target, ok := strings.CutPrefix(name, "lumi/")
			if !ok {
				continue
			}
			if !strings.HasPrefix(target, "internal/") {
				bad = append(bad, fmt.Sprintf("%s: a package must not import %s", at, target))
				continue
			}
			if who, ok := b.Only[target]; ok {
				only(who, imp, target)
			}
			if to := b.layer(target); to >= from && !sibling(pkg, target) {
				bad = append(bad, fmt.Sprintf("%s: %s (%s) must not import %s (%s); put the code into the lowest package that has what it needs, or else pass that as a function", at, pkg, b.Layers[from].Owns, target, b.Layers[to].Owns))
			}
		}
	}
	more, err := wrote.check(b.Tables)
	if err != nil {
		return err
	}
	return problems(append(bad, more...))
}

func (b boundaries) layer(pkg string) int {
	return slices.IndexFunc(b.Layers, func(l layer) bool { return matches(l.Packages, pkg) })
}

func matches(patterns []string, pkg string) bool {
	for _, p := range patterns {
		if prefix, ok := strings.CutSuffix(p, "/..."); ok && (pkg == prefix || strings.HasPrefix(pkg, prefix+"/")) {
			return true
		}
		if p == pkg {
			return true
		}
	}
	return false
}

func sibling(from, to string) bool {
	return strings.HasPrefix(to, from+"/") || strings.HasPrefix(from, to+"/")
}
