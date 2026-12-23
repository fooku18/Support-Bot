package remotemcp

import (
	"bytes"
	"reflect"
	"regexp"
	"slices"
	"strings"
)

var plainRef = regexp.MustCompile(`^#/(\$defs|definitions)/([^/~%]+)$`)

func isReserved(name string) bool { return strings.EqualFold(name, reserved) }

type search struct {
	root    map[string]any
	visited map[uintptr]bool
}

func mayNameReserved(schema map[string]any) bool {
	return (&search{schema, map[uintptr]bool{}}).in(schema)
}

func (s *search) in(value any) bool {
	schema, ok := value.(map[string]any)
	if !ok || s.visited[reflect.ValueOf(schema).Pointer()] {
		return false
	}
	top := len(s.visited) == 0
	s.visited[reflect.ValueOf(schema).Pointer()] = true
	if slices.ContainsFunc(namesIn(schema), isReserved) {
		return true
	}
	for pattern := range fields(schema["patternProperties"]) {
		if strings.Contains(strings.ToLower(pattern), reserved) {
			return true
		}
	}
	target := s.target(schema["$ref"])
	unclear := has(schema, "$ref") && target == nil || has(schema, "$dynamicRef") || has(schema, "propertyNames") || has(schema, "$id") && !top
	if unclear && bytes.Contains(bytes.ToLower(compact(s.root)), []byte(`"`+reserved+`"`)) {
		return true
	}
	parts := []any{target}
	for _, keyword := range []string{"dependencies", "dependentSchemas"} {
		for _, dependent := range fields(schema[keyword]) {
			parts = append(parts, dependent)
		}
	}
	for _, keyword := range []string{"allOf", "anyOf", "oneOf", "not", "if", "then", "else"} {
		if all, ok := schema[keyword].([]any); ok {
			parts = append(parts, all...)
		} else {
			parts = append(parts, schema[keyword])
		}
	}
	return slices.ContainsFunc(parts, s.in)
}

func (s *search) target(ref any) map[string]any {
	text, _ := ref.(string)
	at := plainRef.FindStringSubmatch(text)
	if at == nil {
		return nil
	}
	target, _ := fields(s.root[at[1]])[at[2]].(map[string]any)
	return target
}

func namesIn(schema map[string]any) []string {
	var out []string
	keys := func(v any) {
		for name := range fields(v) {
			out = append(out, name)
		}
	}
	listed := func(v any) {
		all, _ := v.([]any)
		for _, one := range all {
			if name, ok := one.(string); ok {
				out = append(out, name)
			}
		}
	}
	keys(schema["properties"])
	listed(schema["required"])
	keys(schema["const"])
	choices, _ := schema["enum"].([]any)
	for _, one := range choices {
		keys(one)
	}
	for _, keyword := range []string{"dependencies", "dependentRequired", "dependentSchemas"} {
		keys(schema[keyword])
		for _, dependent := range fields(schema[keyword]) {
			listed(dependent)
		}
	}
	return out
}

func fields(v any) map[string]any {
	out, _ := v.(map[string]any)
	return out
}

func has(schema map[string]any, keyword string) bool {
	_, ok := schema[keyword]
	return ok
}
