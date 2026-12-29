package remotemcp

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/mcp"
	"lumi/internal/redact"
	"lumi/internal/settings"
)

const (
	reserved   = "confirmed"
	mostSchema = 16 << 10
)

const (
	credentialEcho = "credential_echo"
	invalidName    = "invalid_name"
	duplicate      = "duplicate"
	invalidSchema  = "invalid_schema"
	schemaTooLarge = "schema_too_large"
	requiresTask   = "requires_task_execution"
	destructive    = "destructive"
	mutating       = "mutating"
	needsConfirmed = "requires_confirmed"
)

var (
	toolName  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	unusual   = regexp.MustCompile(`[^A-Za-z0-9._-]`)
	acronym   = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)
	hump      = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	writeVerb = regexp.MustCompile(`(?:^|[._-])(?:un)?(?:create|update|upsert|delete|remove|set|add|edit|manage|sync|publish|clone|start|conclude|cancel|trigger|steer|enable|disable|mitigate|execute|write|send|post|patch|put|insert|replace|destroy|drop|deploy|upload|apply|grant|revoke|purge|erase|wipe|truncate|terminate|kill|reset|revert|rollback|archive|restore|rename|move|merge|approve|reject|assign|invite|submit|import|restart|stop|pause|resume|scale|reboot|shutdown|suspend|lock|unlock|flush|invalidate|rotate|transfer|refund|charge|pay|notify|subscribe|unsubscribe|ban|unblock|register|unregister|install|uninstall|invoke|run|email|schedule|call|message|block|book|comment|reply|unpause|unsuspend|unassign|unpublish|shut[._-]?down|power[._-]?(?:off|on))(?:[._-]|$)`)
)

func looksLikeAWrite(name string) bool {
	return writeVerb.MatchString(strings.ToLower(hump.ReplaceAllString(acronym.ReplaceAllString(name, "${1}_$2"), "${1}_$2")))
}

func classified(all []mcp.Tool) []settings.FoundTool {
	times, done := map[string]int{}, map[string]bool{}
	for _, t := range all {
		times[t.Name]++
	}
	out := []settings.FoundTool{}
	for _, t := range all {
		found := classify(t, times[t.Name] > 1)
		if !done[found.Name] {
			out, done[found.Name] = append(out, found), true
		}
	}
	return out
}

func classify(t mcp.Tool, twice bool) settings.FoundTool {
	name, reason := t.Name, ""
	input, output := object(t.InputSchema), object(t.OutputSchema)
	switch hints := t.Annotations; {
	case redact.Held(t.Name) || redact.Held(string(t.InputSchema)):
		name, reason = "!"+unusual.ReplaceAllString(redact.Secrets(t.Name), "?"), credentialEcho
	case !toolName.MatchString(t.Name):
		name, reason = "!"+unusual.ReplaceAllString(t.Name, "?"), invalidName
	case twice:
		reason = duplicate
	case len(t.InputSchema) > mostSchema:
		reason = schemaTooLarge
	case input["type"] != "object" || len(t.OutputSchema) > 0 && string(t.OutputSchema) != "null" && output == nil:
		reason = invalidSchema
	case t.Execution.TaskSupport == "required":
		reason = requiresTask
	case hints.DestructiveHint:
		reason = destructive
	case hints.ReadOnlyHint != nil && !*hints.ReadOnlyHint:
		reason = mutating
	}
	found := settings.FoundTool{Name: name[:min(128, len(name))], Class: settings.Blocked, Reason: reason, Input: json.RawMessage("{}")}
	if reason != "" {
		return found
	}
	hash := digest(input, output)
	properties := fields(input["properties"])
	shape, declared := properties[reserved]
	delete(properties, reserved)
	if namesReserved(input) {
		found.Reason = needsConfirmed
		return found
	}
	found.Hash, found.Input, found.Reserved = hash, compact(input), declared
	found.Confirms = fields(shape)["type"] == "boolean"
	switch {
	case looksLikeAWrite(t.Name):
		found.Class = settings.NameBlocked
	case t.Annotations.ReadOnlyHint != nil:
		found.Class = settings.ReadOnly
	default:
		found.Class = settings.Unmarked
	}
	return found
}

func isReserved(name string) bool { return strings.EqualFold(name, reserved) }

func namesReserved(input map[string]any) bool {
	names := slices.Collect(maps.Keys(fields(input["properties"])))
	required, _ := input["required"].([]any)
	for _, one := range required {
		name, _ := one.(string)
		names = append(names, name)
	}
	return slices.ContainsFunc(names, isReserved)
}

func object(raw json.RawMessage) map[string]any {
	var out map[string]any
	json.Unmarshal(raw, &out)
	return out
}

func fields(v any) map[string]any {
	out, _ := v.(map[string]any)
	return out
}

func compact(v any) json.RawMessage {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	encoder.Encode(v)
	return bytes.TrimSpace(b.Bytes())
}

func digest(input, output map[string]any) string {
	definition := map[string]any{"inputSchema": input}
	if output != nil {
		definition["outputSchema"] = output
	}
	sum := sha256.Sum256(compact(definition))
	return hex.EncodeToString(sum[:])
}

var rules = map[string]bool{
	"type": true, "enum": true, "const": true, "default": true, "required": true, "dependentRequired": true, "format": true, "pattern": true,
	"minimum": true, "maximum": true, "exclusiveMinimum": true, "exclusiveMaximum": true, "multipleOf": true, "minLength": true, "maxLength": true,
	"minItems": true, "maxItems": true, "uniqueItems": true, "minContains": true, "maxContains": true, "minProperties": true, "maxProperties": true,
	"contentEncoding": true, "contentMediaType": true, "nullable": true, "deprecated": true,
	"$ref": true, "$dynamicRef": true, "$id": true, "$schema": true, "$anchor": true, "$dynamicAnchor": true,
}

var named = map[string]bool{"properties": true, "patternProperties": true, "$defs": true, "definitions": true, "dependentSchemas": true, "dependencies": true}

var nested = map[string]bool{
	"items": true, "prefixItems": true, "allOf": true, "anyOf": true, "oneOf": true, "not": true, "if": true, "then": true, "else": true,
	"additionalProperties": true, "unevaluatedProperties": true, "additionalItems": true, "unevaluatedItems": true, "contains": true, "propertyNames": true, "contentSchema": true,
}

func withoutProse(schema any) any {
	fields, ok := schema.(map[string]any)
	if !ok {
		return schema
	}
	out := map[string]any{}
	for key, value := range fields {
		children, isObject := value.(map[string]any)
		all, isList := value.([]any)
		switch {
		case named[key] && isObject:
			clean := map[string]any{}
			for name, child := range children {
				clean[name] = withoutProse(child)
			}
			value = clean
		case nested[key] && isList:
			clean := make([]any, len(all))
			for i, child := range all {
				clean[i] = withoutProse(child)
			}
			value = clean
		case nested[key]:
			value = withoutProse(value)
		case !rules[key]:
			continue
		}
		out[key] = value
	}
	return out
}
