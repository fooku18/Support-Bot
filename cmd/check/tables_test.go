package main

import (
	"go/parser"
	"go/token"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestWhoMayWriteATable(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("internal/db/migrations", 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("internal/db/migrations/1.sql", []byte("create table runs (id int);\ncreate table votes (id int);\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		code   map[string]string
		shared map[string][]string
		want   string
	}{
		"one writer":          {map[string]string{"a": "insert into runs", "b": "select 1 from runs"}, nil, ""},
		"no table":            {map[string]string{"a": "please update the page", "b": "update the page"}, nil, ""},
		"two writers":         {map[string]string{"a": "insert into runs", "b": "x; delete from runs"}, nil, "a, b all write the table runs"},
		"both are listed":     {map[string]string{"a": "insert into runs", "b": "update runs"}, map[string][]string{"runs": {"a", "b"}}, ""},
		"one is not listed":   {map[string]string{"a": "insert into runs", "b": "update runs"}, map[string][]string{"runs": {"a"}}, "b writes the table runs, which belongs to a"},
		"one writes no more":  {map[string]string{"a": "insert into runs"}, map[string][]string{"runs": {"a", "b"}}, "b does not write the table runs any more"},
		"one may write all":   {map[string]string{"a": "update votes", "b": "update votes"}, map[string][]string{"*": {"b"}}, ""},
		"a name that goes on": {map[string]string{"a": "update runs_old", "b": "update runs"}, nil, ""},
	} {
		w := writers{}
		for _, pkg := range slices.Sorted(maps.Keys(c.code)) {
			file, err := parser.ParseFile(token.NewFileSet(), "x.go", "package x\nvar q = `"+c.code[pkg]+"`\n", 0)
			if err != nil {
				t.Fatal(err)
			}
			w.add(pkg, file)
		}
		bad, err := w.check(c.shared)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(bad, "\n"); (got == "") != (c.want == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}
