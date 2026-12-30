package llm

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
)

type Model struct {
	Key           string `json:"key"`
	Route         string `json:"route"`
	ID            string `json:"model"`
	Label         string `json:"label"`
	WebSearch     bool   `json:"webSearch"`
	ContextTokens int    `json:"contextTokens"`
	MaxOutput     int    `json:"maxOutputTokens"`
}

func (m Model) Name() string { return cmp.Or(m.Label, m.Key) }

func (m Model) defers() bool {
	_, version := antVersion(m.ID)
	return (m.Route == routeAnthropic || m.Route == routeVertexClaude) && (version == 0 || version >= 405)
}

const (
	routeAnthropic    = "anthropic"
	routeOpenAI       = "openai"
	routeVertexClaude = "vertex-claude"
	routeVertexGemini = "vertex-gemini"
)

var (
	keyPattern   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,23}$`)
	labelPattern = regexp.MustCompile(`^[\p{L}\p{N}](?:[\p{L}\p{N} .()+-]{0,46}[\p{L}\p{N}.()+-])?$`)
	idPattern    = regexp.MustCompile(`^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*/)?[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:@[a-z0-9]+)?$`)
)

func parse(raw string) ([]Model, error) {
	var models []Model
	d := json.NewDecoder(strings.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(&models); err != nil || d.Decode(&struct{}{}) != io.EOF {
		problem := `it must be a JSON array such as [{"key":"opus","route":"anthropic","model":"claude-opus-5-6"}]`
		if err != nil && strings.Contains(err.Error(), "unknown field") {
			problem = strings.TrimPrefix(err.Error(), "json: ") + "; an entry has key, route, model, label, webSearch, contextTokens and maxOutputTokens"
		}
		return nil, errors.New("MODEL_CATALOG: " + problem)
	}
	if len(models) == 0 || len(models) > 16 {
		return nil, fmt.Errorf("MODEL_CATALOG has %d entries; it needs 1 to 16", len(models))
	}
	seen := map[string]bool{}
	for i := range models {
		m := &models[i]
		if problem := m.problem(); problem != "" {
			return nil, fmt.Errorf("MODEL_CATALOG entry %d (%q): %s", i+1, m.Key, problem)
		}
		if seen[m.Key] {
			return nil, fmt.Errorf("MODEL_CATALOG has two entries with the key %q", m.Key)
		}
		seen[m.Key] = true
		m.ContextTokens = cmp.Or(m.ContextTokens, 64_000)
		m.MaxOutput = cmp.Or(m.MaxOutput, 32_000)
	}
	return models, nil
}

func (m Model) problem() string {
	switch {
	case !keyPattern.MatchString(m.Key) || m.Key == "default":
		return `key needs 1 to 24 lower-case letters, digits or hyphens, starts with a letter and is not "default"`
	case len(m.ID) > 128 || !idPattern.MatchString(m.ID) || strings.Contains(m.ID, ".."):
		return "model is not a valid model ID"
	case (m.Route == routeVertexClaude || m.Route == routeVertexGemini) && strings.Contains(m.ID, "/"):
		return "model must be the plain model ID on a Vertex AI route, without a prefix"
	case m.Label != "" && !labelPattern.MatchString(m.Label):
		return "label takes up to 48 letters, digits, spaces and .()+-"
	case m.WebSearch && m.Route == routeVertexGemini:
		return "webSearch is not possible on vertex-gemini: Google does not combine its search with tools"
	case m.ContextTokens != 0 && (m.ContextTokens < 8_000 || m.ContextTokens > 1_000_000):
		return "contextTokens must be between 8000 and 1000000"
	case m.MaxOutput < 0:
		return "maxOutputTokens must be positive"
	}
	return ""
}

func (c *Catalog) All() []Model { return slices.Clone(c.models) }

func (c *Catalog) Model(key string) Model {
	var standard Model
	for _, m := range c.models {
		if m.Key == key {
			return m
		}
		if m.Key == c.fallback {
			standard = m
		}
	}
	return standard
}

func encode(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	err := e.Encode(v)
	return b.Bytes(), err
}
