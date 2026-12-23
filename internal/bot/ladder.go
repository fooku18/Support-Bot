package bot

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"lumi/internal/llm"
	"lumi/internal/settings"
)

type Ladder [][]string

func ParseLadder(raw string, models *llm.Catalog) (Ladder, error) {
	if raw == "" {
		return nil, nil
	}
	var families map[string][]string
	if err := json.Unmarshal([]byte(raw), &families); err != nil {
		return nil, errors.New(`REANSWER_LADDER must be a JSON object of model families, such as {"claude":["sonnet","opus"]}`)
	}
	if len(families) > 2 {
		return nil, fmt.Errorf("REANSWER_LADDER has %d families; it takes at most two", len(families))
	}
	var l Ladder
	seen := map[string]bool{}
	for name, family := range families {
		if len(family) == 0 {
			return nil, fmt.Errorf("REANSWER_LADDER: the family %q names no model", name)
		}
		for _, key := range family {
			if models.Model(key).Key != key {
				return nil, fmt.Errorf("REANSWER_LADDER: %q in the family %q names no entry of MODEL_CATALOG", key, name)
			}
			if seen[key] {
				return nil, fmt.Errorf("REANSWER_LADDER names %q twice", key)
			}
			seen[key] = true
		}
		l = append(l, family)
	}
	return l, nil
}

const (
	unsetIsBelow = "high"
	hardest      = "xhigh"
)

type step struct{ name, label, model, effort string }

func (l Ladder) steps(models *llm.Catalog, model, effort string) []step {
	model = models.Model(model).Key
	out := []step{{"retry", "Try again", model, effort}}
	next := slices.Index(settings.Efforts, effort) + 1
	if effort == "" {
		next = slices.Index(settings.Efforts, unsetIsBelow)
	}
	if next <= slices.Index(settings.Efforts, hardest) {
		out = append(out, step{"effort", "Think harder", model, settings.Efforts[next]})
	}
	for i, family := range l {
		at := slices.Index(family, model)
		if at < 0 {
			continue
		}
		if at+1 < len(family) {
			out = append(out, step{"upgrade", "Upgrade to " + models.Model(family[at+1]).Name(), family[at+1], effort})
		}
		if len(l) == 2 {
			other := l[1-i]
			key := other[min(at, len(other)-1)]
			out = append(out, step{"family", "Try " + models.Model(key).Name(), key, effort})
		}
	}
	return out
}
