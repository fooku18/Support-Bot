package fakemodel

import (
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
)

func blocks(raw json.RawMessage) []Block {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return []Block{{Type: "text", Text: text}}
	}
	var out []Block
	json.Unmarshal(raw, &out)
	return out
}

func (r Request) Blocks(i int) []Block { return blocks(r.Messages[i].Content) }

func (r Request) SystemText() string {
	var parts []string
	for _, b := range blocks(r.System) {
		parts = append(parts, blockText(b))
	}
	return strings.Join(parts, "\n")
}

func (r Request) HasTool(name string) bool {
	return slices.ContainsFunc(r.Tools, func(t ToolName) bool {
		return t.Name == name && (!t.Deferred || slices.Contains(r.referred(), name))
	})
}

func (r Request) referred() []string {
	var out []string
	for i := range r.Messages {
		for _, b := range r.Blocks(i) {
			if b.Type == "tool_result" {
				out = append(out, references(b)...)
			}
		}
	}
	return out
}

func references(result Block) []string {
	var out []string
	for _, b := range blocks(result.Content) {
		if b.Type == "tool_reference" {
			out = append(out, b.ToolName)
		}
	}
	return out
}

func (r Request) AllText() string {
	var parts []string
	for i := range r.Messages {
		for _, b := range r.Blocks(i) {
			parts = append(parts, blockText(b))
		}
	}
	return strings.Join(parts, "\n")
}

func blockText(b Block) string {
	switch b.Type {
	case "text":
		return b.Text
	case "tool_use":
		return string(b.Input)
	case "tool_reference":
		return "loaded " + b.ToolName
	case "tool_result":
		var parts []string
		for _, c := range blocks(b.Content) {
			parts = append(parts, blockText(c))
		}
		return strings.Join(parts, "\n")
	case "document":
		if b.Source == nil {
			return ""
		}
		switch b.Source.Type {
		case "text":
			return b.Source.Data
		case "base64":
			if b.Source.MediaType == "text/plain" {
				data, _ := base64.StdEncoding.DecodeString(b.Source.Data)
				return string(data)
			}
		case "content":
			var parts []string
			for _, c := range blocks(b.Source.Content) {
				parts = append(parts, blockText(c))
			}
			return strings.Join(parts, "\n")
		}
	}
	return ""
}
