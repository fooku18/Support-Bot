package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
)

const mostNamed = 10

type event struct {
	Action, Package, Test, Output string
	ImportPath                    string
}

type ran struct {
	pkg, test string
}

type results struct {
	passed int
	failed []ran
	output map[ran]*strings.Builder
	other  bytes.Buffer
}

type testsFailed struct {
	names  []string
	report string
}

func (f testsFailed) Error() string { return f.report }

func readResults(from io.Reader) *results {
	r := &results{output: map[ran]*strings.Builder{}}
	scan := bufio.NewScanner(from)
	scan.Buffer(nil, 16<<20)
	for scan.Scan() {
		var e event
		if json.Unmarshal(scan.Bytes(), &e) != nil {
			r.other.Write(append(scan.Bytes(), '\n'))
			continue
		}
		r.add(e)
	}
	return r
}

func (r *results) add(e event) {
	of := ran{e.Package + e.ImportPath, e.Test}
	if r.output[of] == nil {
		r.output[of] = &strings.Builder{}
	}
	switch e.Action {
	case "output", "build-output":
		r.output[of].WriteString(e.Output)
	case "pass":
		if e.Test != "" {
			r.passed++
		}
	case "fail", "build-fail":
		r.failed = append(r.failed, of)
	case "skip":
		if e.Test != "" && !strings.HasPrefix(e.Test, "TestBaseline") {
			r.output[of].WriteString("It was skipped, and a skipped test proves nothing.\n")
			r.failed = append(r.failed, of)
		}
	}
}

func (r *results) problem(chosen bool) error {
	if len(r.failed) == 0 {
		return nil
	}
	var report, pkgs, tests, names []string
	for _, of := range r.failed {
		if text := tail(r.output[of].String(), 60); text != "" {
			report = append(report, "--- "+strings.TrimSpace(of.pkg+" "+of.test)+"\n"+text)
		}
		pkg, _, _ := strings.Cut(of.pkg, " ")
		pkg = strings.Replace(pkg, "lumi/", "./", 1)
		test, _, _ := strings.Cut(of.test, "/")
		if name := strings.TrimSpace(pkg + " " + test); !slices.Contains(names, name) && (test != "" || !slices.Contains(pkgs, pkg)) {
			names = append(names, name)
		}
		if !slices.Contains(pkgs, pkg) {
			pkgs = append(pkgs, pkg)
		}
		if test != "" && !slices.Contains(tests, test) {
			tests = append(tests, test)
		}
	}
	if !chosen && len(tests) > 0 {
		again := "go run ./cmd/check test " + strings.Join(pkgs, " ") + " -run '" + strings.Join(tests, "|") + "'"
		report = append(report, "Run them alone: "+again, "A test that passes alone was short of time here: let it wait longer, or for something other than time.")
	}
	if len(names) > mostNamed {
		names = append(names[:mostNamed:mostNamed], fmt.Sprintf("and %d more", len(names)-mostNamed))
	}
	return testsFailed{names, strings.Join(report, "\n")}
}
