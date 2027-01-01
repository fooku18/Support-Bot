package render

import (
	"regexp"
	"strings"
	"unicode/utf16"
)

type Block map[string]any

func markdown(text string) Block { return Block{"type": "markdown", "text": text} }

func Context(text string) Block {
	return Block{"type": "context", "elements": []any{Block{"type": "mrkdwn", "text": text}}}
}

type Button struct {
	Action, Text, Value, URL string
	Primary                  bool
}

func Buttons(id string, buttons ...Button) Block {
	elements := make([]any, 0, len(buttons))
	for _, b := range buttons {
		elements = append(elements, b.element())
	}
	return Block{"type": "actions", "block_id": id, "elements": elements}
}

func (b Button) element() Block {
	e := Block{"type": "button", "action_id": b.Action, "text": Block{"type": "plain_text", "text": Head(b.Text, 75)}}
	if b.Value != "" {
		e["value"] = b.Value
	}
	if b.Primary {
		e["style"] = "primary"
	}
	if b.URL != "" {
		e["url"] = b.URL
	}
	return e
}

var efforts = map[string]string{"low": "Low", "medium": "Mid", "high": "High", "xhigh": "XHigh", "max": "Max"}

func Footer(model, effort string, stopped bool) string {
	name := strings.TrimSpace(model + " " + efforts[effort])
	if stopped {
		return "⚠️ Stopped · *" + name + "*"
	}
	return "✅ Done · *" + name + "*"
}

func Triggered(kind, name, creator string) string {
	label := map[string]string{"schedule": "⏰ Schedule", "webhook": "⚡ Webhook"}[kind]
	return label + " *" + Escape(name) + "* · added by <@" + creator + ">"
}

var ticked = regexp.MustCompile("`{3,}")

func Verbatim(text string) string { return Fence("", text) }

func Fence(kind, text string) string {
	longest := 2
	for _, run := range ticked.FindAllString(text, -1) {
		longest = max(longest, len(run))
	}
	fence := strings.Repeat("`", longest+1)
	return fence + kind + "\n" + text + "\n" + fence
}

var escapes = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func Escape(text string) string { return escapes.Replace(text) }

func Link(url, label string) string { return "<" + Escape(url) + "|" + Escape(label) + ">" }

func Person(id string) string {
	if strings.HasPrefix(id, "B") {
		return "an app"
	}
	return "<@" + id + ">"
}

func Plain(text string) Block { return Block{"type": "plain_text", "text": text, "emoji": false} }

func Section(text Block) Block { return Block{"type": "section", "text": text} }

func Mrkdwn(text string) Block { return Block{"type": "mrkdwn", "text": text} }

func size(text string) int {
	n := 0
	for _, r := range text {
		n += utf16.RuneLen(r)
	}
	return n
}

func Head(text string, most int) string {
	n := 0
	for i, r := range text {
		if n += utf16.RuneLen(r); n > most {
			return text[:i]
		}
	}
	return text
}
