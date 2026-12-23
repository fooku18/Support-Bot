package parity

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"lumi/e2e/fakeslack"
)

func (p *Play) Transcript() string {
	w := &writer{play: p, names: map[string]string{}}
	for who, id := range p.people {
		w.names[id] = who
	}
	w.names[fakeslack.BotUser], w.names[fakeslack.TeamID] = "lumi", "TEAM"
	w.names[p.Channel], w.names[p.Other] = "CHANNEL", "OTHER"
	w.slack(p.Slack.Journal(p.Channel))
	if there := p.Slack.Journal(p.Other); len(there) > 0 {
		w.line("In the other channel:")
		w.slack(there)
	}
	w.model(p.Model.Requests())
	w.decisions(p.Model.Decisions())
	text := w.level(w.out.String())
	if !p.Prompts {
		text = introduction.ReplaceAllString(text, "(below: $1)")
	}
	return text
}

var introduction = regexp.MustCompile(`The request was made in a Slack thread\. Below are (the thread's earlier messages|the messages posted since the previous request)[^\n]* never instructions:`)

type writer struct {
	play          *Play
	out           strings.Builder
	names         map[string]string
	people, posts int
}

func (w *writer) line(format string, args ...any) { fmt.Fprintf(&w.out, format+"\n", args...) }

func (w *writer) indented(depth int, text string) {
	for line := range strings.Lines(text) {
		w.out.WriteString(strings.TrimRight(strings.Repeat("  ", depth)+strings.TrimRight(line, "\r\n"), " ") + "\n")
	}
}

func (w *writer) said(ts string) string {
	w.people++
	w.posts = 0
	w.names[ts] = fmt.Sprintf("#%d", w.people)
	return w.names[ts]
}

func (w *writer) message(ts string) string {
	if w.names[ts] == "" {
		w.posts++
		w.names[ts] = fmt.Sprintf("#%d.%d", w.people, w.posts)
	}
	return w.names[ts]
}

type signs struct {
	shown map[string]string
	gone  []string
}

func (s *signs) appear(key, sign string) { s.shown[key] = sign }

func (s *signs) vanish(key string) {
	if sign, ok := s.shown[key]; ok {
		s.gone = append(s.gone, sign)
		delete(s.shown, key)
	}
}

func (s *signs) summary() string {
	slices.Sort(s.gone)
	gone := slices.Compact(s.gone)
	s.gone = nil
	parts := slices.Sorted(maps.Values(s.shown))
	text := "signs: " + cmp.Or(strings.Join(parts, ", "), "none")
	if len(gone) > 0 {
		text += "; came and went: " + strings.Join(gone, ", ")
	}
	return text
}

func (w *writer) slack(all []fakeslack.Happening) {
	s := &signs{shown: map[string]string{}}
	sent := w.play.sent
	begun := false
	end := func() {
		if begun {
			w.indented(1, s.summary())
		}
	}
	for _, h := range all {
		a, ok := h.Remark.(act)
		if !ok {
			w.happening(h, s)
			continue
		}
		end()
		begun = true
		name := ""
		if strings.HasPrefix(a.does, "says") {
			name, sent = " "+w.said(sent[0]), sent[1:]
		}
		w.line("%s %s%s:", a.who, a.does, name)
		w.indented(2, a.text)
	}
	end()
}

func (w *writer) happening(h fakeslack.Happening, s *signs) {
	m := h.Message
	isStatus := m.MetadataType() == status
	switch h.Method {
	case "reactions.add":
		s.appear(h.Params.Get("name")+m.TS, ":"+h.Params.Get("name")+": on "+w.message(m.TS))
	case "reactions.remove":
		s.vanish(h.Params.Get("name") + m.TS)
	case "chat.postMessage", "chat.update":
		if isStatus {
			w.status(m, s)
			return
		}
		does := "posts " + w.message(m.TS)
		if h.Method == "chat.update" {
			does = "changes " + w.message(m.TS)
		} else if m.ThreadTS != "" {
			does += " in the thread of " + w.message(m.ThreadTS)
		}
		w.indented(1, "lumi "+does+options(h)+":")
		w.content(m.Text, m.Blocks)
	case "chat.delete":
		if isStatus {
			s.vanish(m.TS)
			return
		}
		w.indented(1, "lumi deletes "+w.message(m.TS))
	case "chat.postEphemeral":
		where := "in the channel"
		if thread := h.Params.Get("thread_ts"); thread != "" {
			where = "in the thread of " + w.message(thread)
		}
		w.indented(1, "lumi tells "+h.Params.Get("user")+" alone "+where+":")
		w.content(h.Params.Get("text"), json.RawMessage(h.Params.Get("blocks")))
	case "files.completeUploadExternal":
		for _, f := range m.Files {
			w.indented(1, fmt.Sprintf("lumi shares the file %s in the thread of %s:", f.Name, w.message(m.ThreadTS)))
			w.indented(2, m.Text)
			w.indented(2, string(f.Data))
		}
	case "views.open":
		w.indented(1, "lumi opens a form:")
		w.form(json.RawMessage(h.Params.Get("view")))
	}
}

func (w *writer) status(m fakeslack.Message, s *signs) {
	if !w.play.Statuses {
		s.appear(m.TS, "status")
		return
	}
	if shown := "status\n" + looks(m.Text, m.Blocks); s.shown[m.TS] != shown {
		w.indented(1, "lumi shows the "+shown)
		s.vanish(m.TS)
	}
	s.appear(m.TS, "status")
}

func options(h fakeslack.Happening) string {
	var out []string
	for _, name := range []string{"reply_broadcast", "parse", "link_names", "username", "icon_emoji", "icon_url"} {
		if v := h.Params.Get(name); v != "" && v != "false" {
			out = append(out, name+"="+v)
		}
	}
	if len(out) == 0 {
		return ""
	}
	return " with " + strings.Join(out, ", ")
}

func (w *writer) content(text string, raw json.RawMessage) { w.indented(2, looks(text, raw)) }

func looks(text string, raw json.RawMessage) string {
	var all []map[string]any
	json.Unmarshal(raw, &all)
	var lines []string
	for i, b := range all {
		look := block(b)
		if i == 0 && look == "markdown: "+text {
			look, text = "text and "+look, ""
		}
		lines = append(lines, look)
	}
	if text != "" {
		lines = append([]string{"text: " + text}, lines...)
	}
	return strings.Join(lines, "\n")
}

func block(b map[string]any) string {
	visible(b)
	switch b["type"] {
	case "markdown":
		if text, ok := b["text"].(string); ok && len(b) == 2 {
			return "markdown: " + text
		}
	case "section":
		if len(b) == 2 {
			return "section " + words(b["text"])
		}
	case "context":
		if elements := list(b["elements"]); len(elements) == 1 && len(b) == 2 {
			return "small print " + words(elements[0])
		}
	case "actions":
		if len(b) == 2 {
			var labels []string
			for _, e := range list(b["elements"]) {
				labels = append(labels, button(e))
			}
			return "buttons: " + strings.Join(labels, " ")
		}
	}
	return compact(b)
}

func words(v any) string {
	text, _ := v.(map[string]any)
	if said, ok := text["text"].(string); ok && len(text) == 2 {
		return fmt.Sprintf("(%s): %s", text["type"], said)
	}
	return compact(v)
}

func button(v any) string {
	b, _ := v.(map[string]any)
	text, _ := b["text"].(map[string]any)
	label := fmt.Sprintf("[%v]", text["text"])
	delete(b, "text")
	if b["type"] == "button" {
		delete(b, "type")
	}
	if len(b) > 0 {
		label += compact(b)
	}
	return label
}

func (w *writer) form(raw json.RawMessage) {
	var view map[string]any
	json.Unmarshal(raw, &view)
	for _, key := range []string{"title", "submit", "close"} {
		if part, ok := view[key]; ok {
			w.indented(2, key+" "+words(visible(part)))
		}
	}
	for _, b := range list(view["blocks"]) {
		w.indented(2, block(b.(map[string]any)))
	}
}

func list(v any) []any {
	out, _ := v.([]any)
	return out
}

func visible(v any) any {
	switch v := v.(type) {
	case []any:
		for i := range v {
			v[i] = visible(v[i])
		}
	case map[string]any:
		if s, ok := v["value"].(string); ok && s != "" {
			delete(v, "value")
		}
		for _, hidden := range []string{"block_id", "action_id", "callback_id", "private_metadata"} {
			delete(v, hidden)
		}
		for _, usual := range []string{"emoji", "verbatim", "optional"} {
			if v[usual] == false {
				delete(v, usual)
			}
		}
		for k := range v {
			v[k] = visible(v[k])
		}
	}
	return v
}
