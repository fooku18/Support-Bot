package conversations

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"lumi/e2e/fakeslack"
)

type place struct {
	ts      string
	buttons []fakeslack.Button
}

func (p *Play) Press(who, label string) {
	p.Helper()
	var now []place
	for _, m := range p.Slack.Channel(p.Channel) {
		if m.FromApp() && !m.Deleted {
			now = append(now, place{m.TS, m.Buttons()})
		}
	}
	p.press(who, "presses", label, append(now, p.private(who)...))
}

func (p *Play) PressOld(who, label string) {
	p.Helper()
	var ever []place
	for _, h := range p.Slack.Journal(p.Channel) {
		if strings.HasPrefix(h.Method, "chat.") {
			ever = append(ever, place{h.Message.TS, h.Message.Buttons()})
		}
	}
	p.press(who, "still sees the button and presses", label, append(ever, p.private(who)...))
}

func (p *Play) private(who string) (out []place) {
	for _, e := range p.Slack.Ephemerals(p.people[who]) {
		if e.Channel == p.Channel {
			out = append(out, place{e.TS, e.Buttons()})
		}
	}
	return out
}

func (p *Play) press(who, does, label string, places []place) {
	p.Helper()
	slices.SortStableFunc(places, func(a, b place) int { return strings.Compare(a.ts, b.ts) })
	for _, c := range slices.Backward(places) {
		if i := slices.IndexFunc(c.buttons, func(b fakeslack.Button) bool { return b.Text == label }); i >= 0 {
			p.remark(who, does, label)
			p.pressed[who] = append(p.pressed[who], p.Slack.Click(p.people[who], p.Channel, c.ts, c.buttons[i]))
			p.until("what follows when "+who+" presses "+label, p.answered)
			p.settle()
			return
		}
	}
	p.Fatalf("nothing in %s has the button %q for %s:\n%s", p.Name, label, who, p.Transcript())
}

func (p *Play) answered() bool {
	all := p.Slack.Journal(p.Channel)
	return len(all) > 0 && all[len(all)-1].Remark == nil
}

type form struct {
	fakeslack.View
	of string
}

func (p *Play) forms() (out []form) {
	for _, h := range p.Slack.Journal(p.Channel) {
		if h.Method == "views.open" {
			out = append(out, form{fakeslack.View{View: []byte(h.Params.Get("view"))}, h.Params.Get("trigger_id")})
		}
	}
	return out
}

func (p *Play) form(who string) (view fakeslack.View) {
	p.Helper()
	if len(p.pressed[who]) == 0 {
		p.Fatalf("%s has pressed nothing in %s that opens a form", who, p.Name)
	}
	last := p.pressed[who][len(p.pressed[who])-1]
	p.until("the form that the last press of "+who+" opens", func() bool {
		forms := p.forms()
		i := slices.IndexFunc(forms, func(f form) bool { return f.of == last })
		if i >= 0 {
			view = forms[i].View
		}
		return i >= 0
	})
	return view
}

type Fields map[string]string

func (p *Play) Submit(who string, fields Fields) {
	p.Helper()
	p.submit(who, "sends the form with", p.form(who), fields)
}

func (p *Play) SubmitAgo(who string, fields Fields, ago int) {
	p.Helper()
	forms := p.forms()
	if ago < 1 || len(forms) <= ago || !slices.Contains(p.pressed[who], forms[len(forms)-1-ago].of) {
		p.Fatalf("%d before the last of %d forms in %s is no older form of %s:\n%s", ago, len(forms), p.Name, who, p.Transcript())
	}
	p.submit(who, "sends the older form with", forms[len(forms)-1-ago].View, fields)
}

func (p *Play) submit(who, does string, view fakeslack.View, fields Fields) {
	p.Helper()
	state := view.State()
	var said []string
	for _, label := range slices.Sorted(maps.Keys(fields)) {
		p.fill(view, state, label, fields[label])
		said = append(said, label+": "+fields[label])
	}
	p.remark(who, does, strings.Join(said, "\n"))
	answer := string(p.Slack.Submit(p.people[who], view.View, state)(p.Patience))
	p.settle()
	if answer != "" && answer != "{}" && answer != "null" {
		p.remark("the form", "answers", answer)
	}
}

func (p *Play) fill(view fakeslack.View, state fakeslack.State, label, given string) {
	p.Helper()
	type words struct{ Text string }
	var shape struct {
		Blocks []struct {
			ID      string `json:"block_id"`
			Label   words
			Element struct {
				Type    string
				Options []struct {
					Text  words
					Value string
				}
			}
		}
	}
	p.must(json.Unmarshal(view.View, &shape))
	for _, b := range shape.Blocks {
		if b.Label.Text != label {
			continue
		}
		if b.Element.Type == "plain_text_input" {
			state.Type(b.ID, given)
			return
		}
		var values []string
		for _, o := range b.Element.Options {
			if strings.Contains("\n"+given+"\n", "\n"+o.Text.Text+"\n") {
				values = append(values, o.Value)
			}
		}
		if b.Element.Type == "checkboxes" {
			state.Check(b.ID, values...)
			return
		}
		if len(values) != 1 {
			p.Fatalf("the form of %s has no single option %q for %q", p.Name, given, label)
		}
		state.Pick(b.ID, values[0])
		return
	}
	p.Fatalf("the form of %s has no field %q", p.Name, label)
}
