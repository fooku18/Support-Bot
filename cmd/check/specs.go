package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type claim struct {
	Package, File, Test string
	Docker              bool
}

type proof struct {
	Break string `json:"break"`
	File  string `json:"file"`
	Old   string `json:"old"`
	New   string `json:"new"`
}

var (
	requirement = regexp.MustCompile(`(?m)^- \*\*([A-Z]{3}-\d+)\*\* \S`)
	mention     = regexp.MustCompile(`\*\*([A-Z]{3}-\d+)\*\*`)
)

func checkSpecs() error {
	specs, bad, err := readSpecs()
	if err != nil {
		return err
	}
	claims, err := readClaims()
	if err != nil {
		return err
	}
	proofs, err := readProofs()
	if err != nil {
		return err
	}
	untested, unproven := map[string][]string{}, map[string][]string{}
	for _, id := range slices.SortedFunc(maps.Keys(specs), byNumber) {
		if len(claims[id]) == 0 {
			untested[specs[id]] = append(untested[specs[id]], id)
		}
		p, ok := proofs[id]
		if !ok {
			unproven[specs[id]] = append(unproven[specs[id]], id)
			continue
		}
		if _, err := p.apply(); err != nil {
			bad = append(bad, fmt.Sprintf("%s: the proof of %s is stale: %v", proofFile(id), id, err))
		}
	}
	for _, f := range slices.Sorted(maps.Keys(untested)) {
		bad = append(bad, fmt.Sprintf("%s: no test for %s; write tests that call spec.Covers(t, %q)", f, strings.Join(untested[f], ", "), untested[f][0]))
	}
	for _, f := range slices.Sorted(maps.Keys(unproven)) {
		id := unproven[f][0]
		bad = append(bad, fmt.Sprintf("%s: no proof for %s; add to %s the smallest edit that breaks each one: {%q: {\"break\", \"file\", \"old\", \"new\"}}, then run `go run ./cmd/check prove %s`", f, strings.Join(unproven[f], ", "), proofFile(id), id, id))
	}
	for _, id := range slices.Sorted(maps.Keys(claims)) {
		if specs[id] == "" {
			bad = append(bad, fmt.Sprintf("%s: %s claims %s, which no spec in specs/ defines", claims[id][0].Package, claims[id][0].Test, id))
		}
	}
	for _, id := range slices.Sorted(maps.Keys(proofs)) {
		if specs[id] == "" {
			bad = append(bad, fmt.Sprintf("%s: %s is in no spec; delete its proof", proofFile(id), id))
		}
	}
	return problems(bad)
}

func byNumber(a, b string) int {
	return cmp.Or(strings.Compare(a[:3], b[:3]), cmp.Compare(number(a), number(b)))
}

func readSpecs() (map[string]string, []string, error) {
	files, err := filepath.Glob("specs/*.md")
	if err != nil {
		return nil, nil, err
	}
	specs := map[string]string{}
	prefixes := map[string]string{}
	var bad []string
	for _, f := range files {
		f = filepath.ToSlash(f)
		if f == "specs/README.md" {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			return nil, nil, err
		}
		found := requirement.FindAllStringSubmatch(string(src), -1)
		if len(found) != len(mention.FindAllString(string(src), -1)) {
			bad = append(bad, f+": every bold ID must start a list item: `- **ABC-1** One fact.`")
		}
		for _, m := range found {
			id := m[1]
			if specs[id] != "" {
				bad = append(bad, fmt.Sprintf("%s: %s is already used in %s; take the next free number", f, id, specs[id]))
			}
			prefix := id[:3]
			if owner := prefixes[prefix]; owner != "" && owner != f {
				bad = append(bad, fmt.Sprintf("%s: prefix %s belongs to %s", f, prefix, owner))
			}
			specs[id], prefixes[prefix] = f, f
		}
	}
	wrong, err := checkNumbers(specs, prefixes)
	return specs, append(bad, wrong...), err
}

const numbersFile = "specs/numbers.json"

type numbers struct {
	Highest int   `json:"highest"`
	Retired []int `json:"retired"`
}

func checkNumbers(specs, prefixes map[string]string) ([]string, error) {
	src, err := os.ReadFile(numbersFile)
	if err != nil {
		return nil, err
	}
	var records map[string]numbers
	strict := json.NewDecoder(bytes.NewReader(src))
	strict.DisallowUnknownFields()
	if err := strict.Decode(&records); err != nil {
		return nil, fmt.Errorf("%s: %w", numbersFile, err)
	}
	var bad []string
	highest := map[string]int{}
	for id := range specs {
		highest[id[:3]] = max(highest[id[:3]], number(id))
	}
	for _, id := range slices.SortedFunc(maps.Keys(specs), byNumber) {
		prefix, n := id[:3], number(id)
		record, ok := records[prefix]
		switch {
		case !ok:
		case slices.Contains(record.Retired, n):
			free := max(record.Highest, highest[prefix], slices.Max(record.Retired)) + 1
			bad = append(bad, fmt.Sprintf("%s: %s is retired; take the next free number, %s-%d", specs[id], id, prefix, free))
		case n > record.Highest:
			bad = append(bad, fmt.Sprintf("%s: %s is above the highest number %d of %s; raise it to %d", specs[id], id, record.Highest, numbersFile, n))
		}
	}
	for _, prefix := range slices.Sorted(maps.Keys(prefixes)) {
		if _, ok := records[prefix]; !ok {
			gaps := listed(numbers{Highest: highest[prefix]}.open(prefix, specs))
			bad = append(bad, fmt.Sprintf("%s: no record of %s, the prefix of %s; add %q: {\"highest\": %d, \"retired\": [%s]}", numbersFile, prefix, prefixes[prefix], prefix, highest[prefix], gaps))
		}
	}
	for _, prefix := range slices.Sorted(maps.Keys(records)) {
		record := records[prefix]
		open := record.open(prefix, specs)
		if prefixes[prefix] == "" && len(open) > 0 {
			bad = append(bad, fmt.Sprintf("%s: no spec has the prefix %s; retire its numbers %s too or restore the spec", numbersFile, prefix, listed(open)))
		} else {
			for _, n := range open {
				bad = append(bad, fmt.Sprintf("%s: %s-%d is in no spec; record it as retired", numbersFile, prefix, n))
			}
		}
		for _, n := range record.Retired {
			if n > record.Highest {
				bad = append(bad, fmt.Sprintf("%s: %s-%d is retired and above the highest number %d; raise it to %d", numbersFile, prefix, n, record.Highest, n))
			}
		}
	}
	return bad, nil
}

func (r numbers) open(prefix string, specs map[string]string) (out []int) {
	for n := 1; n <= r.Highest; n++ {
		if specs[fmt.Sprintf("%s-%d", prefix, n)] == "" && !slices.Contains(r.Retired, n) {
			out = append(out, n)
		}
	}
	return out
}

func listed(all []int) string {
	return strings.Trim(strings.ReplaceAll(fmt.Sprint(all), " ", ", "), "[]")
}

func number(id string) int {
	n, _ := strconv.Atoi(id[4:])
	return n
}

func readClaims() (map[string][]claim, error) {
	files, err := goFiles()
	if err != nil {
		return nil, err
	}
	out := map[string][]claim{}
	for _, f := range files {
		if !strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		file, err := parser.ParseFile(token.NewFileSet(), f, src, 0)
		if err != nil {
			return nil, err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Covers" {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); !ok || x.Name != "spec" {
				return true
			}
			test := enclosingTest(file, call.Pos())
			for _, arg := range call.Args[1:] {
				if lit, ok := arg.(*ast.BasicLit); ok {
					id, _ := strconv.Unquote(lit.Value)
					c := claim{Package: "./" + path.Dir(f), File: f, Test: test, Docker: needsDocker(src)}
					if !slices.Contains(out[id], c) {
						out[id] = append(out[id], c)
					}
				}
			}
			return true
		})
	}
	return out, nil
}

func proofFile(id string) string { return "specs/proofs/" + id[:3] + ".json" }

func readProofs() (map[string]proof, error) {
	files, err := filepath.Glob("specs/proofs/*.json")
	if err != nil {
		return nil, err
	}
	out := map[string]proof{}
	for _, f := range files {
		src, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		var one map[string]proof
		if err := json.Unmarshal(src, &one); err != nil {
			return nil, fmt.Errorf("%s: %w", filepath.ToSlash(f), err)
		}
		for id, p := range one {
			if filepath.ToSlash(f) != proofFile(id) {
				return nil, fmt.Errorf("%s: the proof of %s belongs into %s", filepath.ToSlash(f), id, proofFile(id))
			}
			out[id] = p
		}
	}
	return out, nil
}

func (p proof) apply() (string, error) {
	if !matches([]string{"cmd/lumi/...", "internal/..."}, path.Dir(p.File)) || strings.HasSuffix(p.File, "_test.go") {
		return "", fmt.Errorf("%s is no part of the program; break what the test tests, not the test", p.File)
	}
	src, err := os.ReadFile(p.File)
	if errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("%s does not exist", p.File)
	}
	if err != nil {
		return "", err
	}
	if p.Break == "" || p.Old == "" || p.Old == p.New {
		return "", errors.New(`it needs "break" (what is broken, in words), "file", "old" and a different "new"`)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")
	if n := strings.Count(text, p.Old); n != 1 {
		return "", fmt.Errorf("\"old\" occurs %d times in %s, not once; quote the code that now implements the requirement", n, p.File)
	}
	return strings.Replace(text, p.Old, p.New, 1), nil
}
