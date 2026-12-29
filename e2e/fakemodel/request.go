package fakemodel

import (
	"encoding/base64"
	"encoding/json"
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
	for _, t := range r.Tools {
		if t.Name == name {
			return true
		}
	}
	return false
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
