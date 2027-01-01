package fakeslack

import (
	"encoding/json"
	"net/url"
	"slices"
	"unicode/utf8"
)

type block struct {
	Type      string            `json:"type"`
	Text      json.RawMessage   `json:"text"`
	Title     string            `json:"title"`
	Elements  []json.RawMessage `json:"elements"`
	Accessory json.RawMessage   `json:"accessory"`
	Rows      [][]struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		Elements []struct {
			Elements []struct {
				Text string `json:"text"`
			} `json:"elements"`
		} `json:"elements"`
	} `json:"rows"`
	Chart struct {
		Type     string `json:"type"`
		Segments []point
		Series   []struct {
			Name string  `json:"name"`
			Data []point `json:"data"`
		} `json:"series"`
		Axis struct {
			Categories []string `json:"categories"`
		} `json:"axis_config"`
	} `json:"chart"`
}

type point struct {
	Label string   `json:"label"`
	Value *float64 `json:"value"`
}

func validBlocks(p url.Values) string {
	if !p.Has("blocks") {
		if len(p.Get("text")) == 0 {
			return "no_text"
		}
		return ""
	}
	var blocks []block
	if json.Unmarshal([]byte(p.Get("blocks")), &blocks) != nil {
		return "invalid_blocks_format"
	}
	if len(blocks) > 50 {
		return "invalid_blocks"
	}
	markdown, tables := 0, 0
	for _, b := range blocks {
		switch b.Type {
		case "markdown":
			var text string
			if json.Unmarshal(b.Text, &text) != nil || text == "" {
				return "invalid_blocks"
			}
			markdown += utf8.RuneCountInString(text)
		case "section":
			var text struct{ Text string }
			if b.Text != nil && (json.Unmarshal(b.Text, &text) != nil || text.Text == "" || utf8.RuneCountInString(text.Text) > 3000) || b.Accessory != nil && !(block{Elements: []json.RawMessage{b.Accessory}}).validButtons() {
				return "invalid_blocks"
			}
		case "context":
			if len(b.Elements) == 0 || len(b.Elements) > 10 || !b.validContext() {
				return "invalid_blocks"
			}
		case "actions":
			if len(b.Elements) == 0 || len(b.Elements) > 25 || !b.validButtons() {
				return "invalid_blocks"
			}
		case "table":
			if tables++; tables > 1 || !b.validTable() {
				return "invalid_attachments"
			}
		case "data_visualization":
			if !b.validChart() {
				return "invalid_blocks"
			}
		case "rich_text":
			if len(b.Elements) == 0 || slices.ContainsFunc(b.Elements, func(raw json.RawMessage) bool { return !validRichText(raw) }) {
				return "invalid_blocks"
			}
		default:
			return "invalid_blocks"
		}
	}
	if markdown > 12000 {
		return "msg_blocks_too_long"
	}
	return ""
}

func validRichText(raw json.RawMessage) bool {
	var part struct {
		Type     string `json:"type"`
		Elements []struct {
			Type string  `json:"type"`
			Text *string `json:"text"`
		} `json:"elements"`
	}
	if json.Unmarshal(raw, &part) != nil || !slices.Contains([]string{"rich_text_section", "rich_text_list", "rich_text_preformatted", "rich_text_quote"}, part.Type) {
		return false
	}
	for _, e := range part.Elements {
		if e.Type == "text" && (e.Text == nil || *e.Text == "") {
			return false
		}
	}
	return len(part.Elements) > 0
}

func (b block) validContext() bool {
	return !slices.ContainsFunc(b.Elements, func(raw json.RawMessage) bool {
		var e struct{ Type string }
		return json.Unmarshal(raw, &e) != nil || !slices.Contains([]string{"mrkdwn", "plain_text", "image"}, e.Type)
	})
}

func (b block) validButtons() bool {
	actions := map[string]bool{}
	for _, raw := range b.Elements {
		var e element
		if json.Unmarshal(raw, &e) != nil || actions[e.ActionID] || e.Type == "button" && (e.label() == "" || units(e.label()) > 75 || units(e.Value) > 2000) {
			return false
		}
		actions[e.ActionID] = true
	}
	return true
}

func (b block) validTable() bool {
	chars := 0
	for _, row := range b.Rows {
		if len(row) == 0 || len(row) > 20 || len(row) != len(b.Rows[0]) {
			return false
		}
		for _, c := range row {
			if c.Type == "raw_text" && c.Text == "" {
				return false
			}
			chars += utf8.RuneCountInString(c.Text)
			for _, section := range c.Elements {
				for _, e := range section.Elements {
					chars += utf8.RuneCountInString(e.Text)
				}
			}
		}
	}
	return len(b.Rows) > 0 && len(b.Rows) <= 100 && chars <= 10_000
}

func (b block) validChart() bool {
	if b.Title == "" || utf8.RuneCountInString(b.Title) > 50 {
		return false
	}
	if b.Chart.Type == "pie" {
		for _, s := range b.Chart.Segments {
			if s.Value == nil || *s.Value <= 0 || utf8.RuneCountInString(s.Label) > 20 {
				return false
			}
		}
		return len(b.Chart.Segments) > 0 && len(b.Chart.Segments) <= 12
	}
	n := len(b.Chart.Axis.Categories)
	for _, s := range b.Chart.Series {
		if len(s.Data) != n || s.Name == "" || utf8.RuneCountInString(s.Name) > 20 {
			return false
		}
	}
	return n > 0 && n <= 20 && len(b.Chart.Series) > 0 && len(b.Chart.Series) <= 12
}
