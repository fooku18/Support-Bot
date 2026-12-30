package tool

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"lumi/internal/llm"
	"lumi/internal/schema"
)

type Offered struct {
	Tools    []Tool
	Findable []Tool
	System   []string
	Searches int
	InReach  []string
}

const (
	searchTools  = "search_tools"
	mostFound    = 3
	longestEntry = 150
	howToSearch  = "To discover available tools, call search_tools with a keyword query. Matching tools are loaded automatically — there is no separate load step. After searching, call the tool directly."
	whatIsThere  = "The following tools can be found with search_tools. Any listed tool that is not in your tool list cannot be called yet. Call search_tools with a keyword first — matching tools are then loaded automatically and can be called in the next step.\n\nAvailable tools:"
)

func Discover(all []Tool, history []llm.Message) Offered {
	var out Offered
	var hidden []Tool
	for _, t := range all {
		out.InReach = append(out.InReach, t.Name)
		if t.Always {
			out.Tools = append(out.Tools, t)
		} else {
			hidden = append(hidden, t)
		}
	}
	if len(hidden) == 0 {
		return out
	}
	loaded := loadedIn(history)
	out.Findable = hidden
	out.Tools = append([]Tool{search(hidden, loaded)}, out.Tools...)
	for _, name := range loaded {
		if i := slices.IndexFunc(hidden, func(t Tool) bool { return t.Name == name }); i >= 0 {
			out.Tools = append(out.Tools, hidden[i])
		}
	}
	list := []string{whatIsThere}
	for _, t := range hidden {
		list = append(list, fmt.Sprintf("- `%s`: %s", t.Name, start(t.short())))
	}
	out.System = []string{howToSearch, strings.Join(list, "\n")}
	return out
}

func (t Tool) short() string { return cmp.Or(t.Short, t.Description) }

func start(description string) string {
	text := []rune(strings.Join(strings.Fields(description), " "))
	if len(text) <= longestEntry {
		return string(text)
	}
	return string(text[:longestEntry-3]) + "..."
}

type found struct {
	Results []match  `json:"results"`
	Loaded  []string `json:"loaded,omitempty"`
	Message string   `json:"message"`
}

type match struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	named       bool
	score       float64
}

func loadedIn(history []llm.Message) []string {
	var out []string
	add := func(names ...string) {
		for _, name := range names {
			if !slices.Contains(out, name) {
				out = append(out, name)
			}
		}
	}
	for _, m := range history {
		for _, b := range m.Blocks {
			if b.Kind == llm.Call {
				add(b.Name)
			}
			add(loads(b)...)
		}
	}
	return out
}

func loads(b llm.Block) []string {
	var f found
	if b.Kind != llm.Result || b.Name != searchTools || json.Unmarshal([]byte(b.Text), &f) != nil {
		return nil
	}
	return f.Loaded
}

func WithLoads(history []llm.Message) []llm.Message {
	out := slices.Clone(history)
	for i, m := range out {
		out[i].Blocks = slices.Clone(m.Blocks)
		for at, b := range m.Blocks {
			out[i].Blocks[at].Loads = loads(b)
		}
	}
	return out
}

func search(hidden []Tool, loaded []string) Tool {
	return New(Spec{
		Name:        searchTools,
		Description: "Search for available tools by keyword. Use this when you need a capability you don't currently have. Returns a list of matching tools, which are loaded automatically and can be called now — no separate load step is required.",
		Input:       schema.Object(schema.Need("query", schema.String(`Search keywords (e.g., "weather", "github issue", "database query")`))),
		Public:      true,
	}, func(_ context.Context, _ Request, in struct{ Query string }) (Result, error) {
		f := found{Results: best(hidden, in.Query)}
		if len(f.Results) == 0 {
			f.Message = fmt.Sprintf("No tools found matching %q. Try different keywords.", in.Query)
			return JSON(f)
		}
		already := ""
		for _, m := range f.Results {
			f.Loaded = append(f.Loaded, m.Name)
			if slices.Contains(loaded, m.Name) {
				already = " Some were already loaded."
			}
		}
		f.Message = fmt.Sprintf("Found and loaded %d tool(s): %s. Call them now.%s", len(f.Loaded), strings.Join(f.Loaded, ", "), already)
		return JSON(f)
	})
}

var hump = regexp.MustCompile(`([a-z0-9])([A-Z])`)

func words(text string) []string {
	all := strings.FieldsFunc(strings.ToLower(text), func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune(`-_.,;:!?()[]{}'"`, r)
	})
	return slices.DeleteFunc(all, func(w string) bool { return len(w) < 2 })
}

func wordsOf(t Tool) []string {
	text := t.Name
	if split := hump.ReplaceAllString(t.Name, "$1 $2"); split != t.Name {
		text += " " + split
	}
	return words(text + " " + t.short())
}

func best(tools []Tool, query string) []match {
	texts := make([][]string, len(tools))
	average := 0.0
	for i, t := range tools {
		texts[i] = wordsOf(t)
		average += float64(len(texts[i])) / float64(len(tools))
	}
	asked := words(query)
	named := strings.FieldsFunc(query, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '-'
	})
	matches := []match{}
	for i, t := range tools {
		m := match{Name: t.Name, Description: t.short(), named: slices.Contains(named, t.Name)}
		for _, w := range asked {
			m.score += relevance(texts, i, w, average)
			if name := strings.ToLower(t.Name); name != w && strings.Contains(name, w) {
				m.score += 2
			}
		}
		if m.score > 0 || m.named {
			matches = append(matches, m)
		}
	}
	slices.SortStableFunc(matches, func(a, b match) int {
		if a.named != b.named {
			if a.named {
				return -1
			}
			return 1
		}
		return cmp.Compare(b.score, a.score)
	})
	return matches[:min(len(matches), mostFound)]
}

func relevance(texts [][]string, i int, word string, average float64) float64 {
	having, times := 0.0, 0.0
	for j, text := range texts {
		n := 0.0
		for _, w := range text {
			if w == word {
				n++
			}
		}
		if n > 0 {
			having++
		}
		if j == i {
			times = n
		}
	}
	const saturation, lengthMatters = 1.5, 0.75
	rarity := math.Log((float64(len(texts))-having+0.5)/(having+0.5) + 1)
	return rarity * times * (saturation + 1) / (times + saturation*(1-lengthMatters+lengthMatters*float64(len(texts[i]))/average))
}
