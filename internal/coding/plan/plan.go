package plan

import (
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/sandbox"
)

const (
	MergeRequest = "merge_request"
	SandboxOnly  = "sandbox_only"

	Confirm = "Build it"
	Revise  = "Change"

	mostListed = 25
	mostKept   = 40
)

type Plan struct {
	Goal        string     `json:"goal"`
	SideEffects string     `json:"sideEffects,omitempty"`
	Deliverable string     `json:"deliverable"`
	Acceptance  Acceptance `json:"acceptance"`
	Changes     []Change   `json:"changes"`
	Checks      []Check    `json:"checks"`
	OutOfScope  []string   `json:"outOfScope"`
	Assumptions []string   `json:"assumptions"`
	Notes       string     `json:"notes"`
}

type Acceptance struct {
	Case     string `json:"case"`
	Fixture  string `json:"fixture"`
	Expected string `json:"expected"`
}

type Change struct {
	File             string   `json:"file"`
	What             string   `json:"what"`
	Symbols          []Symbol `json:"symbols"`
	NoSymbolsBecause string   `json:"noSymbolsBecause"`
}

type Symbol struct {
	Name    string   `json:"name"`
	New     bool     `json:"new"`
	Search  string   `json:"search"`
	Callers []Caller `json:"callers"`
}

type Caller struct {
	Path        string `json:"path"`
	NeedsChange bool   `json:"needsChange"`
	Why         string `json:"why"`
}

type Check struct {
	Cwd     string `json:"cwd"`
	Command string `json:"command"`
	CIOnly  bool   `json:"ciOnly,omitempty"`
}

type Target struct {
	Checkout, Project, Branch string
}

type Broad struct {
	Symbol, Search string
	Count          int
	Files          []string
}

type Checked struct {
	Problems []string `json:"-"`
	Gaps     []string
	Broad    []Broad
	Searched int
	Callers  int
	Targets  []Target
}

type Asked struct {
	Plan    Plan
	Checked Checked
	Seen    bool
}

type Search func(text string) (sandbox.Referring, error)

func Needle(search string) string {
	return strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(search), "()"))
}

func Path(file string) string {
	file = strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(file), sandbox.Root), "/")
	return strings.TrimPrefix(path.Clean("/"+file), "/")
}

func (p Plan) Clean() Plan {
	p.Changes, p.Checks = slices.Clone(p.Changes), slices.Clone(p.Checks)
	for i, c := range p.Changes {
		c.File, c.Symbols = Path(c.File), slices.Clone(c.Symbols)
		for j, s := range c.Symbols {
			s.Search, s.Callers = strings.TrimSpace(s.Search), slices.Clone(s.Callers)
			for k := range s.Callers {
				s.Callers[k].Path = Path(s.Callers[k].Path)
			}
			c.Symbols[j] = s
		}
		p.Changes[i] = c
	}
	for i := range p.Checks {
		p.Checks[i].Cwd = Path(p.Checks[i].Cwd)
	}
	if p.Deliverable == "" {
		p.Deliverable = MergeRequest
	}
	return p
}

func Checkout(file string) string {
	name, _, _ := strings.Cut(file, "/")
	return name
}

func (p Plan) needed() []string {
	var out []string
	for _, c := range p.Changes {
		for _, s := range c.Symbols {
			for _, one := range s.Callers {
				if one.NeedsChange && !slices.Contains(out, one.Path) {
					out = append(out, one.Path)
				}
			}
		}
	}
	return out
}

func (p Plan) Files() []string {
	var out []string
	for _, c := range p.Changes {
		out = append(out, c.File)
	}
	out = append(out, p.needed()...)
	slices.Sort(out)
	return slices.Compact(out)
}

func (p Plan) Checkouts() []string {
	var out []string
	for _, file := range p.Files() {
		out = append(out, Checkout(file))
	}
	return slices.Compact(out)
}

func (p Plan) Check(checkouts []string, search Search) Checked {
	var out Checked
	wrong := func(format string, args ...any) { out.Problems = append(out.Problems, fmt.Sprintf(format, args...)) }
	gap := func(format string, args ...any) { out.Gaps = append(out.Gaps, fmt.Sprintf(format, args...)) }
	inside := func(what, file string, whole bool) {
		if !slices.Contains(checkouts, Checkout(file)) || !whole && !strings.Contains(file, "/") {
			wrong("%s %s must be a path <checkout>/<file> in a cloned checkout; the cloned checkouts are %s.", what, code(file), all(checkouts, "none"))
		}
	}
	planned := map[string]bool{}
	for _, c := range p.Changes {
		if !planned[c.File] {
			inside("change", c.File, false)
		}
		planned[c.File] = true
	}
	for _, c := range p.Checks {
		inside("check cwd", c.Cwd, true)
	}
	callers := map[string]bool{}
	for _, c := range p.Changes {
		if len(c.Symbols) == 0 && strings.TrimSpace(c.NoSymbolsBecause) == "" {
			wrong("change %s names no symbols: list the functions, types, exports, endpoints, routes, events or config keys it changes or adds, or say in noSymbolsBecause why it has none.", code(c.File))
		}
		for _, s := range c.Symbols {
			label := fmt.Sprintf("symbol %s in %s", code(s.Name), code(c.File))
			listed := map[string]bool{c.File: true}
			for _, one := range s.Callers {
				inside("caller of "+label+":", one.Path, false)
				if one.NeedsChange && !planned[one.Path] {
					gap("%s: caller %s needs a change, so add it to changes with what changes there.", label, code(one.Path))
				}
				listed[one.Path] = true
			}
			if s.New {
				continue
			}
			s.Search = Needle(s.Search)
			if s.Search == "" {
				wrong("%s exists already, so give its search: the fixed string its callers write (a qualified name, a route path, an event or config key).", label)
				continue
			}
			found, err := search(s.Search)
			switch {
			case err != nil:
				gap("%s: its search %s could not run, so its callers are not checked.", label, code(s.Search))
			case found.Count == 0:
				gap("%s: its search %s matches no file at the base commit of the cloned checkouts. Write it exactly as the code does, or mark the symbol new.", label, code(s.Search))
			case found.Count > mostListed:
				out.Broad = append(out.Broad, Broad{s.Name, s.Search, found.Count, found.Files[:min(len(found.Files), mostKept)]})
			default:
				out.Searched++
				var missing []string
				for _, file := range found.Files {
					if !listed[file] {
						missing = append(missing, file)
					} else if file != c.File {
						callers[file] = true
					}
				}
				if len(missing) > 0 {
					gap("%s: its search %s also matches %s. Read each and list it in callers with needsChange and why.", label, code(s.Search), all(missing, ""))
				}
			}
		}
	}
	out.Callers = len(callers)
	return out
}

var confirming = regexp.MustCompile("(?i)^(?:<@[UW][A-Z0-9]+(?:\\|[^>]*)?>\\s*)*`?(?:confirm plan|build it)`?\\s*[.!]?(?:\\s+\\*?sent using\\*?\\s+<@[UW][A-Z0-9]+(?:\\|[^>]*)?>)?$")

func Confirms(answer string) (yes bool, more string) {
	first, rest, _ := strings.Cut(strings.TrimSpace(answer), "\n")
	return confirming.MatchString(strings.TrimSpace(first)), strings.TrimSpace(rest)
}

type Deviation struct {
	File, Note string
}

func (p Plan) Beyond(earlier []string, checkout string, changed []string) []Deviation {
	own := p.Files()
	var out []Deviation
	for _, file := range changed {
		if full := checkout + "/" + file; !sandbox.Generated(file) && !slices.Contains(own, full) && !slices.Contains(earlier, full) {
			out = append(out, Deviation{full, "not in the plan"})
		}
	}
	for _, full := range own {
		if file, ok := strings.CutPrefix(full, checkout+"/"); ok && !sandbox.Generated(file) && !slices.Contains(changed, file) {
			out = append(out, Deviation{full, "planned, unchanged"})
		}
	}
	slices.SortStableFunc(out, func(a, b Deviation) int { return strings.Compare(a.File, b.File) })
	return out
}
