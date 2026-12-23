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
	var report, keys, names []string
	for _, of := range r.failed {
		key := strings.TrimSpace(of.pkg + " " + of.test)
		if text := tail(r.output[of].String(), 60); text != "" {
			report = append(report, "--- "+key+"\n"+text)
		}
		pkg, _, _ := strings.Cut(strings.TrimPrefix(of.pkg, "lumi/"), " ")
		test, _, _ := strings.Cut(of.test, "/")
		name := strings.TrimSpace(pkg + " " + test)
		known := slices.ContainsFunc(names, func(n string) bool { return n == name || test == "" && strings.HasPrefix(n, pkg+" ") })
		if keys = append(keys, key); !known {
			names = append(names, name)
		}
	}
	if !chosen {
		report = append(report, rerun(keys))
	}
	if len(names) > mostNamed {
		names = append(names[:mostNamed:mostNamed], fmt.Sprintf("and %d more", len(names)-mostNamed))
	}
	return testsFailed{names, strings.Join(report, "\n")}
}
