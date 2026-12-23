package main

import (
	"bufio"
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

func testJobs(pkgs []string, name string) (plain, docker job, err error) {
	alone, withDocker, err := testsIn(pkgs, name)
	if err != nil {
		return plain, docker, err
	}
	if len(alone)+len(withDocker) == 0 {
		return plain, docker, fmt.Errorf("no test in %s matches %q", strings.Join(pkgs, " "), name)
	}
	var names []string
	for _, key := range withDocker {
		_, test, _ := strings.Cut(key, " ")
		names = append(names, test)
	}
	plain = job{Packages: packagesOf(alone), Name: name}
	docker = job{Packages: packagesOf(withDocker), Name: "^(" + strings.Join(names, "|") + ")$", Docker: true}
	return plain, docker, nil
}

func testsIn(pkgs []string, name string) (alone, withDocker []string, err error) {
	files, err := goFiles()
	if err != nil {
		return nil, nil, err
	}
	first, _, _ := strings.Cut(name, "/")
	wanted, err := regexp.Compile(first)
	if err != nil {
		return nil, nil, fmt.Errorf("-run %s: %w", name, err)
	}
	for _, f := range files {
		if !strings.HasSuffix(f, "_test.go") || !matches(trimmed(pkgs), path.Dir(f)) {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			return nil, nil, err
		}
		for _, m := range testName.FindAllSubmatch(src, -1) {
			key := path.Dir(f) + " " + string(m[1])
			switch {
			case !wanted.Match(m[1]) || string(m[1]) == "TestMain":
			case needsDocker(src):
				withDocker = append(withDocker, key)
			default:
				alone = append(alone, key)
			}
		}
	}
	return alone, withDocker, nil
}

func packagesOf(keys []string) []string {
	var out []string
	for _, key := range keys {
		dir, _, _ := strings.Cut(key, " ")
		out = append(out, "./"+dir)
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func trimmed(patterns []string) []string {
	var out []string
	for _, p := range patterns {
		out = append(out, strings.TrimSuffix(strings.TrimPrefix(filepath.ToSlash(p), "./"), "/"))
	}
	return out
}

var (
	testName  = regexp.MustCompile(`(?m)^func (Test\w+)\(`)
	dockerTag = regexp.MustCompile(`(?m)^//go:build .*\bdocker\b`)
)

func needsDocker(src []byte) bool { return dockerTag.Match(src) }

type event struct {
	Action, Package, Test, Output, OutputType, ImportPath string
	Elapsed                                               float64
}

type outcome struct {
	passed  int
	failed  []string
	reasons map[string]string
	output  map[string]*strings.Builder
	last    map[string]string
	seconds map[string]float64
	stray   bytes.Buffer
	racing  string
	race    strings.Builder
}

func goTest(args ...string) (*outcome, error) {
	cmd := exec.Command("go", append([]string{"test", "-race", "-json", "-vet=off", "-timeout=10m", "-parallel=8", "-p=" + strconv.Itoa(places())}, args...)...)
	if !slices.Contains(args, "-count=1") {
		cmd.Env = append(os.Environ(), "LUMI_TEST_PATIENCE=1m")
	}
	o := &outcome{reasons: map[string]string{}, output: map[string]*strings.Builder{}, last: map[string]string{}, seconds: map[string]float64{}}
	cmd.Stderr = &o.stray
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	scan := bufio.NewScanner(stdout)
	scan.Buffer(nil, 16<<20)
	for scan.Scan() {
		var e event
		if json.Unmarshal(scan.Bytes(), &e) != nil {
			o.stray.Write(append(scan.Bytes(), '\n'))
			continue
		}
		o.add(e)
	}
	return o, cmd.Wait()
}

func (o *outcome) add(e event) {
	key := strings.TrimSpace(strings.TrimPrefix(e.Package+e.ImportPath, "lumi/") + " " + e.Test)
	if o.output[key] == nil {
		o.output[key] = &strings.Builder{}
	}
	switch e.Action {
	case "output", "build-output":
		switch {
		case strings.HasPrefix(e.OutputType, "error"):
			o.reasons[key] += e.Output
		case e.Test == "" || e.OutputType != "frame":
			o.output[key].WriteString(e.Output)
		}
		if e.Test != "" {
			o.last[e.Package] = key
		}
		if strings.Contains(e.Output, "WARNING: DATA RACE") {
			o.racing = e.Package
		}
		if o.racing != "" && o.racing == e.Package {
			o.race.WriteString(e.Output)
		}
		if strings.HasPrefix(e.Output, "==================") {
			o.racing = ""
		}
	case "pass":
		if e.Test == "" {
			break
		}
		o.passed++
		if !strings.Contains(e.Test, "/") {
			o.seconds[key] = e.Elapsed
		}
	case "fail", "build-fail":
		diedIn := o.last[e.Package]
		if e.Test == "" && diedIn != "" && !o.anyFailed(key+" ") {
			o.reasons[key] = o.reasons[diedIn]
			o.output[key].WriteString(o.output[diedIn].String())
		}
		o.failed = append(o.failed, key)
	case "skip":
		if e.Test != "" {
			o.failed = append(o.failed, key)
			o.output[key].WriteString("a skipped test proves nothing; let it run in the gate's container, or delete it\n")
		}
	}
}

func (o *outcome) anyFailed(within string) bool {
	return slices.ContainsFunc(o.failed, func(key string) bool { return strings.HasPrefix(key, within) })
}

var (
	routineLog = regexp.MustCompile(`(?m)^.*(level=|"level":")(DEBUG|INFO).*\n?`)
	errorLog   = regexp.MustCompile(`(?m)^.*(level=|"level":")ERROR.*$`)
	dying      = regexp.MustCompile(`(?m)^(panic|fatal error): `)
)

func (o *outcome) why(key string) string {
	reason, rest := ends(o.reasons[key], 20, 40), routineLog.ReplaceAllString(o.output[key].String(), "")
	if at := dying.FindStringIndex(rest); at != nil {
		return strings.TrimSpace(reason + "\n" + ends(rest[at[0]:], 60, 0))
	}
	if reason != "" {
		return strings.TrimSpace(reason + "\n" + tail(rest, 20))
	}
	if !o.anyFailed(key + "/") {
		return tail(rest, 60)
	}
	if logged := errorLog.FindAllString(rest, 20); len(logged) > 0 {
		return "only subtests failed, see above; the errors in the log they share:\n" + strings.Join(logged, "\n")
	}
	return ""
}

func (o *outcome) neverRan(j job) error {
	wanted, withDocker, err := testsIn(j.Packages, j.Name)
	if err != nil {
		return err
	}
	if j.Docker {
		wanted = withDocker
	}
	var missing []string
	for _, key := range wanted {
		if _, ran := o.seconds[key]; !ran {
			missing = append(missing, key)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	return fmt.Errorf("these tests did not run, look at the build constraints of their files and at TestMain: %s", strings.Join(missing, ", "))
}

func runTests(j job) error {
	var args []string
	if j.Docker {
		args = append(args, "-tags=docker")
	}
	if j.Name != "" {
		args = append(args, "-run="+j.Name)
	}
	if j.Again {
		args = append(args, "-count=1")
	}
	o, err := goTest(append(args, j.Packages...)...)
	if o == nil {
		return err
	}
	if err == nil && len(o.failed) == 0 {
		if err := o.neverRan(j); err != nil {
			return err
		}
		fmt.Printf("%d tests\n", o.passed)
		return nil
	}
	var bad []string
	for _, key := range o.failed {
		if text := o.why(key); text != "" {
			bad = append(bad, "--- "+key+"\n"+text)
		}
	}
	if len(bad) == 0 {
		bad = append(bad, tail(o.stray.String(), 60))
	}
	if o.race.Len() > 0 {
		bad = append(bad, "--- the race\n"+ends(o.race.String(), 80, 0))
	}
	bad = append(bad, o.again(args)...)
	return errors.New(strings.Join(append(bad, rerun(o.failed)), "\n"))
}

const toRepeat = "run what failed alone: "

func named(step string, err error) string {
	lines := strings.Split(strings.TrimSpace(err.Error()), "\n")
	if repeat, ok := strings.CutPrefix(lines[len(lines)-1], toRepeat); ok {
		return step + " (" + repeat + ")"
	}
	return step
}

func rerun(failed []string) string {
	var pkgs, tests []string
	for _, key := range failed {
		pkg, test, _ := strings.Cut(key, " ")
		if _, err := os.Stat(pkg); err == nil {
			pkgs = append(pkgs, "./"+pkg)
		}
		if name, _, _ := strings.Cut(test, "/"); strings.HasPrefix(name, "Test") {
			tests = append(tests, name)
		}
	}
	slices.Sort(pkgs)
	slices.Sort(tests)
	again := toRepeat + "go run ./cmd/check test " + strings.Join(slices.Compact(pkgs), " ")
	if len(tests) > 0 {
		again += " -run '^(" + strings.Join(slices.Compact(tests), "|") + ")$'"
	}
	return again
}

const worthRepeating = 5

func (o *outcome) again(args []string) []string {
	tests := map[string][]string{}
	count := 0
	for _, key := range o.failed {
		if pkg, test, ok := strings.Cut(key, " "); ok && !strings.Contains(test, "/") {
			tests[pkg] = append(tests[pkg], test)
			count++
		}
	}
	if count > worthRepeating {
		return nil
	}
	var out []string
	for _, pkg := range slices.Sorted(maps.Keys(tests)) {
		second, _ := goTest(append(slices.Clone(args), "-count=1", "-run=^("+strings.Join(tests[pkg], "|")+")$", "./"+pkg)...)
		if second == nil {
			continue
		}
		for _, test := range tests[pkg] {
			if _, ok := second.seconds[pkg+" "+test]; ok {
				remember("unsteady", time.Now().Format(time.DateOnly)+" "+pkg+" "+test)
				out = append(out, fmt.Sprintf("--- %s %s passed when it ran again alone, so it depends on the time, the load or another test. Repair the test: let it wait for what it needs (rig.Eventually) and measure its own clock (rig.Clock, testing/synctest)", pkg, test))
			}
		}
	}
	return out
}

func remember(list, line string) {
	file := filepath.Join(records, list)
	os.MkdirAll(filepath.Dir(file), 0o755)
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintln(f, line)
}

func places() int {
	const each = 450 << 10
	info, err := os.ReadFile("/proc/meminfo")
	m := regexp.MustCompile(`MemAvailable: +(\d+) kB`).FindSubmatch(info)
	if err != nil || m == nil {
		return runtime.NumCPU()
	}
	free, _ := strconv.Atoi(string(m[1]))
	return min(max(free/each, 2), runtime.NumCPU())
}

func report() error {
	o, err := goTest(packages...)
	if o == nil {
		return err
	}
	proofs := map[string]float64{}
	all, err := experiments()
	if err != nil {
		return err
	}
	for _, e := range all {
		if seconds, ok := e.proven(); ok {
			proofs[e.id] = seconds
		}
	}
	unsteady, _ := os.ReadFile(filepath.Join(records, "unsteady"))
	fmt.Printf("slowest tests\n%s\nslowest proofs\n%s\nfailed, then passed alone\n%s\n", slowest(o.seconds), slowest(proofs), tail(string(unsteady), 20))
	return nil
}

func slowest(seconds map[string]float64) string {
	keys := slices.SortedFunc(maps.Keys(seconds), func(a, b string) int { return cmp.Compare(seconds[b], seconds[a]) })
	var out strings.Builder
	for _, key := range keys[:min(len(keys), 15)] {
		fmt.Fprintf(&out, "%6.1f s  %s\n", seconds[key], key)
	}
	return out.String()
}

func tail(s string, lines int) string { return ends(s, 0, lines) }

func ends(s string, first, last int) string {
	list := strings.Split(strings.TrimSpace(s), "\n")
	if between := len(list) - first - last; between > 0 {
		list = slices.Concat(list[:first], []string{fmt.Sprintf("… %d lines left out", between)}, list[first+between:])
	}
	return strings.TrimSpace(strings.Join(list, "\n"))
}
