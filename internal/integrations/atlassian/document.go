package atlassian

import (
	"cmp"
	"strconv"
	"time"
)

type node struct {
	Type    string         `json:"type"`
	Text    string         `json:"text"`
	Content []node         `json:"content"`
	Attrs   map[string]any `json:"attrs"`
	Marks   []node         `json:"marks"`
}

func documentText(n *node) string {
	if n == nil {
		return ""
	}
	return join(n.pieces(0))
}

func (n node) attr(name string) string {
	switch v := n.Attrs[name].(type) {
	case string:
		return v
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	return ""
}

func (n node) number(name string, otherwise int) int {
	if v, ok := n.Attrs[name].(float64); ok {
		return int(v)
	}
	return otherwise
}

func (n node) inner(depth int) []piece {
	if depth > deepest && len(n.Content) > 0 {
		return tooDeep
	}
	var out []piece
	for _, one := range n.Content {
		out = append(out, one.pieces(depth+1)...)
	}
	return out
}

func (n node) texts(depth int) []string {
	if depth > deepest {
		return []string{join(tooDeep)}
	}
	out := make([]string, len(n.Content))
	for i, one := range n.Content {
		out[i] = join(one.inner(depth + 1))
	}
	return out
}

func (n node) pieces(depth int) []piece {
	switch n.Type {
	case "text":
		return inline(n.marked())
	case "hardBreak":
		return inline("\n")
	case "paragraph", "caption":
		return block(join(n.inner(depth)))
	case "heading":
		return heading(n.number("level", 1), join(n.inner(depth)))
	case "bulletList":
		var out []piece
		for _, text := range n.texts(depth) {
			out = append(out, item("-", text)...)
		}
		return out
	case "orderedList":
		return numbered(n.number("order", 1), n.texts(depth))
	case "taskList", "decisionList":
		return n.tasks(depth)
	case "codeBlock":
		return code(n.attr("language"), n.plain())
	case "blockquote":
		return quote(join(n.inner(depth)))
	case "expand", "nestedExpand":
		return append(block(n.attr("title")), n.inner(depth)...)
	case "rule":
		return block("---")
	case "tableRow":
		return row(n.texts(depth))
	case "media", "mediaInline":
		return inline(named("attachment", cmp.Or(n.attr("alt"), n.attr("url"))))
	case "mediaSingle", "mediaGroup":
		return block(join(n.inner(depth)))
	case "inlineCard":
		return inline(n.card())
	case "blockCard", "embedCard":
		return block(n.card())
	case "mention", "status":
		return inline(n.attr("text"))
	case "emoji":
		return inline(cmp.Or(n.attr("text"), n.attr("shortName")))
	case "date":
		return inline(n.date())
	case "extension", "inlineExtension", "bodiedExtension":
		if len(n.Content) == 0 {
			return inline(named("macro", cmp.Or(n.attr("text"), n.attr("extensionKey"))))
		}
	}
	return n.inner(depth)
}

func (n node) tasks(depth int) []piece {
	if depth > deepest {
		return tooDeep
	}
	var out []piece
	for _, one := range n.Content {
		text := join(one.inner(depth + 1))
		switch one.Type {
		case "taskItem", "blockTaskItem":
			out = append(out, task(one.attr("state") == "DONE", text)...)
		case "decisionItem":
			out = append(out, item("-", text)...)
		default:
			out = append(out, piece{text: "  " + indented(join(one.pieces(depth+1)), 2), block: true})
		}
	}
	return out
}

func (n node) marked() string {
	text, address := n.Text, ""
	for _, mark := range n.Marks {
		switch mark.Type {
		case "code":
			text = "`" + text + "`"
		case "link":
			address = mark.attr("href")
		}
	}
	for _, mark := range n.Marks {
		if mark.Type == "strike" {
			text = struck(text)
		}
	}
	return link(text, address)
}

func (n node) plain() string {
	text := n.Text
	for _, one := range n.Content {
		text += one.Text
	}
	return text
}

func (n node) card() string {
	if address := n.attr("url"); address != "" {
		return address
	}
	data, _ := n.Attrs["data"].(map[string]any)
	address, _ := data["url"].(string)
	return address
}

func (n node) date() string {
	ms, err := strconv.ParseInt(n.attr("timestamp"), 10, 64)
	if err != nil {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(time.DateOnly)
}
