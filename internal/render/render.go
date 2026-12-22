package render

import "strings"

type Block map[string]any

func Markdown(text string) Block { return Block{"type": "markdown", "text": text} }

func Context(text string) Block {
	return Block{"type": "context", "elements": []any{map[string]any{"type": "mrkdwn", "text": text}}}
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
