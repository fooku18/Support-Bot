package optimizely

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
)

type scalar json.RawMessage

func (s *scalar) UnmarshalJSON(raw []byte) error {
	*s = nil
	if !bytes.ContainsAny(raw[:1], "{[n") {
		*s = slices.Clone(raw)
	}
	return nil
}

func (s scalar) MarshalJSON() ([]byte, error) {
	if len(s) == 0 {
		return []byte("null"), nil
	}
	return s, nil
}

func (s scalar) text() string {
	var text string
	if json.Unmarshal(s, &text) == nil {
		return text
	}
	return string(s)
}

type percent float64

func (p *percent) UnmarshalJSON(raw []byte) error {
	var basisPoints float64
	err := json.Unmarshal(raw, &basisPoints)
	*p = percent(basisPoints / 100)
	return err
}

func short(text string, longest int) string {
	if r := []rune(text); len(r) > longest {
		return string(r[:longest]) + "… (truncated)"
	}
	return text
}

func productionFirst[V any](environments map[string]V) []string {
	return slices.SortedFunc(maps.Keys(environments), func(a, b string) int {
		return cmp.Or(first(a == "production", b == "production"), strings.Compare(a, b))
	})
}

func first(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return -1
	}
	return 1
}

func decoded(raw json.RawMessage) any {
	var v any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if d.Decode(&v) != nil {
		return nil
	}
	if text, ok := v.(string); ok && strings.HasPrefix(strings.TrimSpace(text), "[") {
		return decoded(json.RawMessage(text))
	}
	return v
}

const deepest = 50

func logic(tree any, leaf func(any) string, depth int) string {
	list, ok := tree.([]any)
	if !ok {
		return leaf(tree)
	}
	if depth > deepest {
		return "…"
	}
	operator := "or"
	if len(list) > 0 {
		if word, ok := list[0].(string); ok && slices.Contains([]string{"and", "or", "not"}, word) {
			operator, list = word, list[1:]
		}
	}
	parts := make([]string, len(list))
	for i, one := range list {
		parts[i] = logic(one, leaf, depth+1)
	}
	switch {
	case len(parts) == 0:
		return "everyone"
	case operator == "not":
		return "NOT (" + strings.Join(parts, " AND ") + ")"
	case len(parts) == 1:
		return parts[0]
	}
	return "(" + strings.Join(parts, " "+strings.ToUpper(operator)+" ") + ")"
}

var (
	personal = regexp.MustCompile(`(?i)(?:user|customer|visitor|client|device)[-_ ]?id$|e-?mail|phone|ip[-_ ]?address|(?:\b|_)ip$|(?-i:[a-z]I[Pp]$)`)
	numeric  = regexp.MustCompile(`^[0-9]{1,20}$`)
)

func condition(leaf any) string {
	c, _ := leaf.(map[string]any)
	word := func(names ...string) string {
		for _, name := range names {
			if text, ok := c[name].(string); ok && text != "" {
				return text
			}
		}
		return ""
	}
	name, match := cmp.Or(word("name"), "?"), cmp.Or(word("match_type", "match"), "exact")
	switch {
	case match == "exists":
		return name + " exists"
	case personal.MatchString(name):
		return name + " " + match + " <hidden>"
	}
	return name + " " + match + " " + short(plain(c["value"]), 200)
}

func plain(v any) string {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if e.Encode(v) != nil {
		return ""
	}
	return strings.TrimSpace(b.String())
}

func (r rule) audienceIDs() []string {
	var out []string
	add := func(id string) {
		if numeric.MatchString(id) && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	for _, id := range r.AudienceIDs {
		add(id.text())
	}
	logic(decoded(r.AudienceConditions), func(leaf any) string {
		add(audienceID(leaf))
		return ""
	}, 0)
	return out
}

func audienceID(leaf any) string {
	switch v := leaf.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case map[string]any:
		if v["audience_id"] != nil {
			return fmt.Sprint(v["audience_id"])
		}
	}
	return ""
}

func (r rule) audience(names map[string]string) string {
	tree, _ := decoded(r.AudienceConditions).([]any)
	if len(tree) == 0 {
		for _, id := range r.AudienceIDs {
			tree = append(tree, id.text())
		}
	}
	if len(tree) == 0 {
		return "everyone"
	}
	return logic(tree, func(leaf any) string {
		id := audienceID(leaf)
		return cmp.Or(names[id], "audience "+cmp.Or(id, "?"))
	}, 0)
}
