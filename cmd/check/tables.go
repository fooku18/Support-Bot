package main

import (
	"fmt"
	"go/ast"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

var (
	created = regexp.MustCompile(`(?m)^create table (?:if not exists )?([a-z_]+)`)
	written = regexp.MustCompile(`\b(?:insert into|update|delete from) ([a-z_]+)`)
	changes = regexp.MustCompile(`(?i)\b(?:(?:drop|alter)\s+[a-z_"]+|(?:rename|truncate)\b)`)
)

const firstThatOnlyAdds = "0001"

func takes(change string) bool {
	return !slices.Contains([]string{"alter table", "drop constraint", "drop index"}, strings.ToLower(strings.Join(strings.Fields(change), " ")))
}

type writers map[string][]string

func (w writers) add(pkg string, file *ast.File) {
	ast.Inspect(file, func(n ast.Node) bool {
		if text, ok := n.(*ast.BasicLit); ok {
			for _, m := range written.FindAllStringSubmatch(text.Value, -1) {
				if !slices.Contains(w[m[1]], pkg) {
					w[m[1]] = append(w[m[1]], pkg)
				}
			}
		}
		return true
	})
}

func (w writers) check(shared map[string][]string) (bad []string, err error) {
	migrations, err := filepath.Glob("internal/db/migrations/*.sql")
	if err != nil {
		return nil, err
	}
	tables := map[string]bool{}
	for _, f := range migrations {
		text, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		for _, m := range created.FindAllStringSubmatch(string(text), -1) {
			tables[m[1]] = true
		}
		all := changes.FindAllString(string(text), -1)
		if at := slices.IndexFunc(all, takes); at >= 0 && filepath.Base(f) >= firstThatOnlyAdds {
			bad = append(bad, fmt.Sprintf("%s: %s; the version before must still work on the database, so a migration only adds. To remove what no version uses any more, raise firstThatOnlyAdds in cmd/check/tables.go past it, in a commit of its own", filepath.ToSlash(f), all[at]))
		}
	}
	for _, table := range slices.Sorted(maps.Keys(tables)) {
		by := slices.DeleteFunc(w[table], func(pkg string) bool { return matches(shared["*"], pkg) })
		listed := shared[table]
		if len(by) > 1 && listed == nil {
			bad = append(bad, fmt.Sprintf("%s all write the table %s; let one of them do it for the others, or list them under tables in boundaries.json", strings.Join(by, ", "), table))
		}
		for _, pkg := range by {
			if listed != nil && !slices.Contains(listed, pkg) {
				bad = append(bad, fmt.Sprintf("%s writes the table %s, which belongs to %s; call one of them, or list it under tables in boundaries.json", pkg, table, strings.Join(listed, ", ")))
			}
		}
		for _, pkg := range listed {
			if !slices.Contains(by, pkg) {
				bad = append(bad, fmt.Sprintf("boundaries.json: %s does not write the table %s any more", pkg, table))
			}
		}
	}
	return bad, nil
}
