package parity

import (
	"bytes"
	"cmp"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
)

var levelers = []struct {
	is *regexp.Regexp
	as string
}{
	{regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)`), "TIME"},
	{regexp.MustCompile(`\d{4}-\d\d-\d\d \d\d:\d\d( UTC)?`), "TIME"},
	{regexp.MustCompile(`<!date\^\d+\^`), "<!date^TIME^"},
	{regexp.MustCompile(`[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}`), "ID"},
	{regexp.MustCompile(`"id":"[\w-]{12,}"`), `"id":"ID"`},
	{regexp.MustCompile(`hooks/channel/[\w.~-]+`), "hooks/channel/SECRET"},
	{regexp.MustCompile(`F0E2E\d{5}`), "FILE"},
	{regexp.MustCompile(`(Line \d{5} of the long stub answer\.)(\s+Line \d{5} of the long stub answer\.)*(\s+Line \d{5} of the long stub answer\.)`), "$1 (and so on) $3"},
	{regexp.MustCompile(`STUB_OK [0-9a-f]{12}`), "STUB_OK"},
}

var (
	stamp     = regexp.MustCompile(`\b(p?)(\d{10})\.?(\d{6})\b`)
	nameTable = regexp.MustCompile(`"names":\{[^{}]*\}`)
)

func (w *writer) level(text string) string {
	text = stamp.ReplaceAllStringFunc(text, func(raw string) string {
		part := stamp.FindStringSubmatch(raw)
		return part[1] + cmp.Or(w.names[part[2]+"."+part[3]], "#?")
	})
	for _, id := range slices.Sorted(maps.Keys(w.names)) {
		text = strings.ReplaceAll(text, id, w.names[id])
	}
	for _, one := range levelers {
		text = one.is.ReplaceAllString(text, one.as)
	}
	return nameTable.ReplaceAllStringFunc(text, func(raw string) string {
		var names map[string]string
		if json.Unmarshal([]byte(strings.TrimPrefix(raw, `"names":`)), &names) != nil {
			return raw
		}
		return `"names":` + compact(names)
	})
}

func compact(v any) string {
	if s, ok := v.(string); ok {
		return strings.Join(strings.Fields(s), " ")
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.Encode(v)
	return strings.TrimSpace(b.String())
}
