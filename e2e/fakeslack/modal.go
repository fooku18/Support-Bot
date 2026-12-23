package fakeslack

import (
	"encoding/json"
	"reflect"
	"slices"
	"time"
	"unicode/utf16"
)

const triggerLasts = 3 * time.Second

type label struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func (l *label) fits(most int) bool {
	return l != nil && l.Type == "plain_text" && l.Text != "" && units(l.Text) <= most
}

func units(text string) int { return len(utf16.Encode([]rune(text))) }

type choice struct {
	Text        *label `json:"text"`
	Value       string `json:"value"`
	Description *label `json:"description"`
}

func (c choice) valid() bool {
	return c.Text.fits(75) && c.Value != "" && len(c.Value) <= 150 && (c.Description == nil || c.Description.fits(75))
}

func (c choice) validBox() bool {
	if c.Text != nil && c.Text.Type == "mrkdwn" {
		c.Text = &label{"plain_text", c.Text.Text}
	}
	return c.valid()
}

type modalBlock struct {
	Type     string            `json:"type"`
	BlockID  string            `json:"block_id"`
	Label    *label            `json:"label"`
	Hint     *label            `json:"hint"`
	Text     *label            `json:"text"`
	Elements []json.RawMessage `json:"elements"`
	Element  *struct {
		Type           string   `json:"type"`
		ActionID       string   `json:"action_id"`
		MaxLength      int      `json:"max_length"`
		InitialValue   *string  `json:"initial_value"`
		Options        []choice `json:"options"`
		InitialOption  *choice  `json:"initial_option"`
		InitialOptions []choice `json:"initial_options"`
	} `json:"element"`
}

type modal struct {
	Type       string       `json:"type"`
	CallbackID string       `json:"callback_id"`
	Metadata   string       `json:"private_metadata"`
	Title      *label       `json:"title"`
	Submit     *label       `json:"submit"`
	Close      *label       `json:"close"`
	Blocks     []modalBlock `json:"blocks"`
}

func (s *Slack) open(trigger string, view json.RawMessage) reply {
	at, known := s.triggers[trigger]
	switch {
	case !known:
		return failure("invalid_trigger_id")
	case at.IsZero():
		return failure("exchanged_trigger_id")
	case time.Since(at) > triggerLasts:
		return failure("expired_trigger_id")
	}
	var m modal
	if json.Unmarshal(view, &m) != nil || !m.valid() {
		return failure("invalid_arguments")
	}
	s.triggers[trigger] = time.Time{}
	s.views = append(s.views, View{TriggerID: trigger, View: view})
	s.touched()
	return reply{"ok": true, "view": reply{"id": s.nextID("V")}}
}

func (m modal) valid() bool {
	if m.Type != "modal" || !m.Title.fits(24) || len(m.Metadata) > 3000 || len(m.Blocks) == 0 || len(m.Blocks) > 100 {
		return false
	}
	seen := map[string]bool{}
	for _, b := range m.Blocks {
		if seen[b.BlockID] && b.BlockID != "" || !b.valid() || (b.Type == "input" && !m.Submit.fits(24)) {
			return false
		}
		seen[b.BlockID] = true
	}
	return m.Close == nil || m.Close.fits(24)
}

func (b modalBlock) valid() bool {
	switch b.Type {
	case "section":
		return b.Text != nil && b.Text.Text != "" && units(b.Text.Text) <= 3000
	case "context":
		return len(b.Elements) > 0 && len(b.Elements) <= 10
	case "input":
	default:
		return false
	}
	e := b.Element
	if e == nil || !b.Label.fits(2000) || (b.Hint != nil && !b.Hint.fits(2000)) {
		return false
	}
	among := func(c choice) bool {
		return slices.ContainsFunc(e.Options, func(o choice) bool { return reflect.DeepEqual(o, c) })
	}
	switch e.Type {
	case "plain_text_input":
		return e.MaxLength >= 0 && e.MaxLength <= 3000 && (e.InitialValue == nil || *e.InitialValue != "" && units(*e.InitialValue) <= max(e.MaxLength, 1))
	case "static_select", "radio_buttons":
		most := map[string]int{"static_select": 100, "radio_buttons": 10}[e.Type]
		return len(e.Options) > 0 && len(e.Options) <= most && !slices.ContainsFunc(e.Options, func(c choice) bool { return !c.valid() }) && (e.InitialOption == nil || among(*e.InitialOption))
	case "checkboxes":
		return len(e.Options) > 0 && len(e.Options) <= 10 && !slices.ContainsFunc(append(e.Options, e.InitialOptions...), func(c choice) bool { return !c.validBox() || !among(c) }) && (e.InitialOptions == nil || len(e.InitialOptions) > 0)
	}
	return false
}

type State map[string]map[string]any

func (v View) State() State {
	var m modal
	json.Unmarshal(v.View, &m)
	out := State{}
	for _, b := range m.Blocks {
		if b.Element == nil {
			continue
		}
		value := map[string]any{"type": b.Element.Type}
		switch b.Element.Type {
		case "plain_text_input":
			value["value"] = b.Element.InitialValue
		case "static_select", "radio_buttons":
			value["selected_option"] = b.Element.InitialOption
		case "checkboxes":
			value["selected_options"] = append([]choice{}, b.Element.InitialOptions...)
		}
		out[b.BlockID] = map[string]any{b.Element.ActionID: value}
	}
	return out
}

func (s State) set(block string, value map[string]any) State {
	for action := range s[block] {
		s[block][action] = value
	}
	return s
}

func (s State) Type(block, text string) State {
	return s.set(block, map[string]any{"type": "plain_text_input", "value": text})
}

func (s State) Pick(block, value string) State {
	kind := "static_select"
	for _, now := range s[block] {
		kind = now.(map[string]any)["type"].(string)
	}
	return s.set(block, map[string]any{"type": kind, "selected_option": reply{"value": value}})
}

func (s State) Check(block string, values ...string) State {
	options := []reply{}
	for _, v := range values {
		options = append(options, reply{"value": v})
	}
	return s.set(block, map[string]any{"type": "checkboxes", "selected_options": options})
}
