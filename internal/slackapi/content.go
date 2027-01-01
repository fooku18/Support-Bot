package slackapi

import (
	"cmp"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxContent  = 16 << 10
	maxAnswer   = 48 << 10
	cutMark     = "\n[truncated]"
	containedIn = 20
	deepest     = 8
)

func (m Message) Content() string { return bounded(once(m.parts()), maxContent) }

func (m Message) ContentWithoutAttribution(mention *regexp.Regexp) string {
	said := func(text string) string { return WithoutAttribution(mention.ReplaceAllString(text, "")) }
	return WithoutAttribution(bounded(onceSaid(m.parts(), said), maxContent))
}

func (m Message) parts() []part {
	parts := []part{mrkdwn(m.Text)}
	for _, a := range objects(decoded(m.Attachments)) {
		if a["is_share"] == true {
			parts = append(parts, forwarded(a)...)
		} else if !isPreview(a) {
			parts = append(parts, attachment(a)...)
		}
	}
	return append(parts, blocks(decoded(m.Blocks))...)
}

func (m Message) Answer() string {
	var body []any
	for _, b := range list(decoded(m.Blocks)) {
		if o, _ := b.(object); str(o, "type") != "context" {
			body = append(body, b)
		}
	}
	answer := once(blocks(body))
	if answer == "" {
		answer = once([]part{mrkdwn(m.Text)})
	}
	return bounded(answer, maxAnswer)
}

func Unfold(all []Message, bot string, folded map[string]string) {
	for i, m := range all {
		if text, ok := folded[m.TS]; ok && m.BotID == bot && !m.Deleted() {
			raw, _ := json.Marshal([]object{{"type": "markdown", "text": text}})
			all[i].Text, all[i].Blocks = "", raw
		}
	}
}

var attribution = regexp.MustCompile(`(?i)\*?Sent using\*?\s*<@[UW][A-Z0-9]+(\|[^>]*)?>`)

func WithoutAttribution(text string) string {
	return strings.TrimSpace(attribution.ReplaceAllString(text, ""))
}

type object = map[string]any

func decoded(raw json.RawMessage) any {
	var v any
	json.Unmarshal(raw, &v)
	return v
}

func list(v any) []any {
	out, _ := v.([]any)
	return out
}

func objects(v any) []object {
	var out []object
	for _, e := range list(v) {
		if o, ok := e.(object); ok {
			out = append(out, o)
		}
	}
	return out
}

func str(o object, key string) string {
	s, _ := o[key].(string)
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return s
}

func number(o object, key string) int {
	n, _ := o[key].(float64)
	return int(max(0, min(n, 1000)))
}

type part struct{ text, comparable string }

func plain(text string) part { return same(text, text) }

func mrkdwn(text string) part { return same(Unescape(text), readable(text)) }

func same(text, comparable string) part { return part{strings.TrimSpace(text), comparable} }

func (p part) key() string {
	return notLetters.ReplaceAllString(strings.ToLower(Unescape(p.comparable)), "")
}

var (
	notLetters = regexp.MustCompile(`[^\p{L}\p{N}]+`)
	reference  = regexp.MustCompile(`<([^<>]+)>`)
	escapes    = strings.NewReplacer("&lt;", "<", "&gt;", ">", "&amp;", "&")
)

func Unescape(text string) string { return escapes.Replace(text) }

func readable(text string) string {
	return reference.ReplaceAllStringFunc(text, func(m string) string {
		target, label, _ := strings.Cut(m[1:len(m)-1], "|")
		if target != "" && strings.ContainsRune("@#!", rune(target[0])) {
			return "<" + target + ">"
		}
		return link(target, label)
	})
}

func link(url, label string) string {
	if label != "" && label != url {
		return label + " (" + url + ")"
	}
	return url
}

func once(parts []part) string { return onceSaid(parts, func(text string) string { return text }) }

func onceSaid(parts []part, said func(string) string) string {
	var whole, bare, text []string
	for _, p := range parts {
		if p.text == "" || p.key() == "" {
			continue
		}
		rest := same(said(p.text), said(p.comparable))
		key, restKey := p.key(), cmp.Or(rest.key(), rest.text)
		if rest.text != "" && !repeats(whole, key) && !repeats(bare, restKey) {
			text = append(text, rest.text)
		}
		whole, bare = append(whole, key), append(bare, restKey)
	}
	return strings.Join(text, "\n")
}

func repeats(earlier []string, key string) bool {
	return slices.ContainsFunc(earlier, func(e string) bool {
		return e == key || len(key) >= containedIn && strings.Contains(e, key)
	})
}

func Bounded(text string) string { return bounded(text, maxContent) }

func bounded(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return cut(text, limit-len(cutMark)) + cutMark
}

func cut(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}

func isPreview(a object) bool {
	return str(a, "from_url") != "" || a["is_msg_unfurl"] == true || a["is_app_unfurl"] == true
}

func forwarded(a object) []part {
	header := "Forwarded message"
	if name, id := str(a, "author_name"), str(a, "author_id"); name != "" {
		header += " from " + name
	} else if id != "" {
		header += " from <@" + id + ">"
	}
	if url := str(a, "from_url"); url != "" {
		header += " (" + url + ")"
	}
	content := object{}
	for k, v := range a {
		if k != "fallback" && k != "footer" {
			content[k] = v
		}
	}
	body := attachment(content)
	for _, entry := range objects(a["message_blocks"]) {
		if m, ok := entry["message"].(object); ok {
			body = append(body, blocks(m["blocks"])...)
		}
	}
	if len(body) == 0 {
		body = append(body, mrkdwn(str(a, "fallback")))
	}
	return append(append([]part{mrkdwn(header + ":")}, body...), mrkdwn(str(a, "footer")))
}

func attachment(a object) []part {
	var out []part
	add := func(p part) {
		if p.text != "" {
			out = append(out, p)
		}
	}
	add(mrkdwn(str(a, "pretext")))
	if title := str(a, "title"); title != "" {
		if url := str(a, "title_link"); url != "" {
			title = link(url, title)
		}
		add(plain(title))
	}
	add(mrkdwn(str(a, "text")))
	for _, f := range objects(a["fields"]) {
		title, value := str(f, "title"), str(f, "value")
		if title != "" && value != "" {
			title += ": "
		}
		add(mrkdwn(title + value))
	}
	out = append(out, blocks(a["blocks"])...)
	add(mrkdwn(str(a, "footer")))
	if len(out) == 0 {
		add(mrkdwn(str(a, "fallback")))
	}
	return out
}

func blocks(v any) []part {
	var out []part
	for _, b := range objects(v) {
		switch str(b, "type") {
		case "header":
			out = append(out, mrkdwn(textObject(b["text"])))
		case "section":
			out = append(out, mrkdwn(textObject(b["text"])))
			for _, f := range list(b["fields"]) {
				out = append(out, mrkdwn(textObject(f)))
			}
		case "context":
			var line []string
			for _, e := range list(b["elements"]) {
				if text := textObject(e); text != "" {
					line = append(line, text)
				}
			}
			out = append(out, mrkdwn(strings.Join(line, " ")))
		case "rich_text":
			out = append(out, plain(richText(b["elements"])))
		case "markdown":
			out = append(out, plain(str(b, "text")))
		case "image":
			out = append(out, plain(str(b, "alt_text")))
		case "table":
			out = append(out, plain(table(b["rows"])))
		case "data_visualization":
			if title := str(b, "title"); title != "" {
				out = append(out, plain("[Chart: "+title+"]"))
			}
		}
	}
	return out
}

func textObject(v any) string {
	o, _ := v.(object)
	if kind := str(o, "type"); kind != "plain_text" && kind != "mrkdwn" {
		return ""
	}
	return str(o, "text")
}

func table(v any) string {
	var rows []string
	for _, row := range list(v) {
		var cells []string
		for _, c := range list(row) {
			cell, _ := c.(object)
			if str(cell, "type") == "rich_text" {
				cells = append(cells, richText(cell["elements"]))
			} else {
				cells = append(cells, str(cell, "text"))
			}
		}
		rows = append(rows, strings.Join(cells, " | "))
	}
	return strings.Join(rows, "\n")
}

func richText(elements any) string {
	var lines []string
	for _, e := range objects(elements) {
		if line := container(e, 0); line != "" {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

func container(e object, depth int) string {
	if depth > deepest {
		return ""
	}
	switch str(e, "type") {
	case "rich_text_section", "rich_text_preformatted":
		return inline(e["elements"])
	case "rich_text_quote":
		return "> " + strings.ReplaceAll(inline(e["elements"]), "\n", "\n> ")
	case "rich_text_list":
		var lines []string
		for i, item := range list(e["elements"]) {
			bullet := "-"
			if str(e, "style") == "ordered" {
				bullet = fmt.Sprintf("%d.", number(e, "offset")+i+1)
			}
			o, _ := item.(object)
			lines = append(lines, strings.Repeat("  ", number(e, "indent"))+bullet+" "+container(o, depth+1))
		}
		return strings.Join(lines, "\n")
	}
	return ""
}

func inline(elements any) string {
	var out strings.Builder
	for _, e := range objects(elements) {
		switch str(e, "type") {
		case "text":
			text, _ := e["text"].(string)
			out.WriteString(text)
		case "link":
			out.WriteString(link(str(e, "url"), str(e, "text")))
		case "user":
			out.WriteString("<@" + str(e, "user_id") + ">")
		case "channel":
			out.WriteString("<#" + str(e, "channel_id") + ">")
		case "usergroup":
			out.WriteString("<!subteam^" + str(e, "usergroup_id") + ">")
		case "broadcast":
			out.WriteString("<!" + str(e, "range") + ">")
		case "emoji":
			out.WriteString(":" + str(e, "name") + ":")
		case "date":
			out.WriteString(str(e, "fallback"))
		}
	}
	return out.String()
}
