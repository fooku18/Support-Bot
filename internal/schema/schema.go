package schema

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Schema struct {
	kind        string
	description string
	fields      []Field
	item        *Schema
	values      []string
	pattern     *regexp.Regexp
	low, high   *float64
	free        bool
	word        string
}

type Field struct {
	name     string
	optional bool
	schema   Schema
}

func Object(fields ...Field) Schema { return Schema{kind: "object", fields: fields} }

func Need(name string, s Schema) Field { return Field{name: name, schema: s} }

func May(name string, s Schema) Field { return Field{name: name, schema: s, optional: true} }

func String(description string) Schema { return Schema{kind: "string", description: description} }

func Int(description string) Schema { return Schema{kind: "integer", description: description} }

func Number(description string) Schema { return Schema{kind: "number", description: description} }

func Bool(description string) Schema { return Schema{kind: "boolean", description: description} }

func Free(description string) Schema {
	return Schema{kind: "object", description: description, free: true}
}

func List(description string, item Schema) Schema {
	return Schema{kind: "array", description: description, item: &item}
}

func (s Schema) OneOf(values ...string) Schema {
	s.values = values
	return s
}

func (s Schema) Like(pattern string) Schema {
	s.pattern = regexp.MustCompile(pattern)
	return s
}

func (s Schema) Between(low, high float64) Schema {
	s.low, s.high = &low, &high
	return s
}

func (s Schema) Or(word, description string) Schema {
	s.word, s.description = word, description
	return s
}

func (s Schema) alone() Schema {
	s.word, s.description = "", ""
	return s
}

func (s Schema) MarshalJSON() ([]byte, error) {
	if s.word != "" {
		return marshal(map[string]any{"description": s.description, "anyOf": []Schema{s.alone(), String("").OneOf(s.word)}})
	}
	var b bytes.Buffer
	put := func(key string, v any) {
		raw, _ := marshal(v)
		if b.Len() > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "%q:%s", key, raw)
	}
	put("type", s.kind)
	if s.description != "" {
		put("description", s.description)
	}
	if s.values != nil {
		put("enum", s.values)
	}
	if s.pattern != nil {
		put("pattern", s.pattern.String())
	}
	if names, ok := map[string][2]string{"string": {"minLength", "maxLength"}, "array": {"minItems", "maxItems"}, "integer": {"minimum", "maximum"}, "number": {"minimum", "maximum"}}[s.kind]; ok && s.low != nil {
		if *s.low != 0 || names[0] == "minimum" {
			put(names[0], *s.low)
		}
		put(names[1], *s.high)
	}
	if s.item != nil {
		put("items", *s.item)
	}
	if s.free {
		put("additionalProperties", true)
	} else if s.kind == "object" {
		var props bytes.Buffer
		required := []string{}
		for i, f := range s.fields {
			raw, err := marshal(f.schema)
			if err != nil {
				return nil, err
			}
			if i > 0 {
				props.WriteByte(',')
			}
			fmt.Fprintf(&props, "%q:%s", f.name, raw)
			if !f.optional {
				required = append(required, f.name)
			}
		}
		put("properties", json.RawMessage("{"+props.String()+"}"))
		put("required", required)
		put("additionalProperties", false)
	}
	return append(append([]byte{'{'}, b.Bytes()...), '}'), nil
}

var identifier = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_$]*$`)

func (s Schema) TypeScript() string {
	if s.word != "" {
		return s.alone().TypeScript() + " | " + strconv.Quote(s.word)
	}
	switch s.kind {
	case "object":
		if s.free {
			return "Record<string, unknown>"
		}
		if len(s.fields) == 0 {
			return "{}"
		}
		fields := make([]string, len(s.fields))
		for i, f := range s.fields {
			name := f.name
			if !identifier.MatchString(name) {
				name = strconv.Quote(name)
			}
			if f.optional {
				name += "?"
			}
			fields[i] = name + ": " + f.schema.TypeScript()
		}
		return "{ " + strings.Join(fields, "; ") + " }"
	case "array":
		if s.item.values != nil {
			return "Array<" + s.item.TypeScript() + ">"
		}
		return s.item.TypeScript() + "[]"
	case "string":
		if s.values == nil {
			return "string"
		}
		values := make([]string, len(s.values))
		for i, v := range s.values {
			values[i] = strconv.Quote(v)
		}
		return strings.Join(values, " | ")
	case "integer", "number":
		return "number"
	case "boolean":
		return "boolean"
	}
	return "unknown"
}

func marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	err := enc.Encode(v)
	return bytes.TrimSpace(b.Bytes()), err
}

func (s Schema) Check(raw json.RawMessage) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		raw = json.RawMessage("{}")
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return errors.New("the input is not valid JSON")
	}
	return s.check("input", v)
}

func (s Schema) check(at string, v any) error {
	wrong := func() error { return fmt.Errorf("%s must be %s", at, article(s.kind)) }
	if text, ok := v.(string); ok && s.word != "" {
		if text == s.word {
			return nil
		}
		if json.Unmarshal([]byte(text), &v) != nil {
			return fmt.Errorf("%s must be %s, or exactly %q", at, article(s.kind), s.word)
		}
	}
	switch s.kind {
	case "object":
		m, ok := v.(map[string]any)
		if !ok {
			return wrong()
		}
		if s.free {
			return nil
		}
		for _, f := range s.fields {
			value, ok := m[f.name]
			if !ok || value == nil {
				if f.optional {
					continue
				}
				return fmt.Errorf("%s.%s is missing", at, f.name)
			}
			if err := f.schema.check(at+"."+f.name, value); err != nil {
				return err
			}
		}
		for _, name := range slices.Sorted(maps.Keys(m)) {
			if !slices.ContainsFunc(s.fields, func(f Field) bool { return f.name == name }) {
				return fmt.Errorf("%s.%s is not a field of this tool", at, name)
			}
		}
	case "array":
		list, ok := v.([]any)
		if !ok {
			return wrong()
		}
		if err := s.bounds(at, float64(len(list)), "entries"); err != nil {
			return err
		}
		for i, e := range list {
			if err := s.item.check(fmt.Sprintf("%s[%d]", at, i), e); err != nil {
				return err
			}
		}
	case "string":
		text, ok := v.(string)
		if !ok {
			return wrong()
		}
		if s.values != nil && !slices.Contains(s.values, text) {
			return fmt.Errorf("%s must be one of: %s", at, strings.Join(s.values, ", "))
		}
		if s.pattern != nil && !s.pattern.MatchString(text) {
			return fmt.Errorf("%s does not match %s", at, s.pattern)
		}
		return s.bounds(at, float64(utf8.RuneCountInString(text)), "characters")
	case "boolean":
		if _, ok := v.(bool); !ok {
			return wrong()
		}
	default:
		n, ok := v.(float64)
		if !ok || (s.kind == "integer" && n != math.Trunc(n)) {
			return wrong()
		}
		return s.bounds(at, n, "")
	}
	return nil
}

func (s Schema) bounds(at string, n float64, unit string) error {
	if s.low == nil || (n >= *s.low && n <= *s.high) {
		return nil
	}
	return errors.New(strings.TrimSpace(fmt.Sprintf("%s must have between %v and %v %s", at, *s.low, *s.high, unit)) + fmt.Sprintf(", not %v", n))
}

func article(kind string) string {
	if strings.ContainsRune("aio", rune(kind[0])) {
		return "an " + kind
	}
	return "a " + kind
}
