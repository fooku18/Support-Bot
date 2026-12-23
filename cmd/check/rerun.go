package main

import (
	"fmt"
	"slices"
	"strings"
)

func rerun(failed []string) string {
	var pkgs, tests []string
	for _, key := range failed {
		pkg, test, _ := strings.Cut(key, " ")
		pkgs = append(pkgs, "./"+strings.TrimPrefix(pkg, "lumi/"))
		if strings.HasPrefix(test, "Test") {
			name, _, _ := strings.Cut(test, "/")
			tests = append(tests, name)
		}
	}
	slices.Sort(pkgs)
	slices.Sort(tests)
	again := "go run ./cmd/check test " + strings.Join(slices.Compact(pkgs), " ")
	if len(tests) == 0 {
		return "run it alone: " + again
	}
	return fmt.Sprintf("run what failed alone: %s -run '^(%s)$'\na test that passes alone depends on the load of the machine or on another test: repair it, also when your change did not touch it",
		again, strings.Join(slices.Compact(tests), "|"))
}
