package render

import "strings"

type Block map[string]any

func Markdown(text string) Block { return Block{"type": "markdown", "text": text} }

func Context(text string) Block {
	return Block{"type": "context", "elements": []any{map[string]any{"type": "mrkdwn", "text": text}}}
}

type Button struct {
	Action, Text, Value string
	Primary             bool
}

func Buttons(id string, buttons ...Button) Block {
	elements := make([]any, 0, len(buttons))
	for _, b := range buttons {
		e := Block{"type": "button", "action_id": b.Action, "text": Block{"type": "plain_text", "text": b.Text}, "value": b.Value}
		if b.Primary {
			e["style"] = "primary"
		}
		elements = append(elements, e)
	}
	return Block{"type": "actions", "block_id": id, "elements": elements}
}

var efforts = map[string]string{"low": "Low", "medium": "Mid", "high": "High", "xhigh": "XHigh", "max": "Max"}

func Footer(model, effort string, stopped bool) string {
	name := strings.TrimSpace(model + " " + efforts[effort])
	if stopped {
		return "⚠️ Stopped · *" + name + "*"
	}
	return "✅ Done · *" + name + "*"
}

func Answer(text, footer string) []any {
	return []any{Markdown(text), Context(footer)}
}
