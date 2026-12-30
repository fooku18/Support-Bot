package bot

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"strings"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/settings"
	"lumi/internal/slacktransport"
)

type Form struct {
	Field   string
	Failed  string
	Members bool
	Do      func(ctx context.Context, s Submission) (queued *Reply, err error)
}

type Submission struct {
	access.Subject
	Values map[string]map[string]Entry
	at     place
}

type Entry struct {
	Value    string `json:"value"`
	Selected struct {
		Value string `json:"value"`
	} `json:"selected_option"`
	Checked []struct {
		Value string `json:"value"`
	} `json:"selected_options"`
}

type Mistake struct{ Field, Text string }

func (m Mistake) Error() string { return m.Text }

func (b *Bot) OnForm(callback string, f Form) { b.forms[callback] = f }

func (b *Bot) submit(ctx context.Context, f Form, i interaction) (any, error) {
	s := Submission{Values: i.View.State.Values}
	if err := json.Unmarshal([]byte(i.View.Metadata), &s.at); err != nil {
		return nil, err
	}
	s.Subject = access.Subject{Team: i.Team.ID, Channel: s.at.Channel, Thread: s.at.Thread, User: i.User.ID}
	_, err := b.Guard.DuringRun(ctx, s.Subject)
	if err == nil && f.Members {
		err = b.Guard.FullMember(ctx, s.Subject)
	}
	var queued *Reply
	if err == nil {
		queued, err = f.Do(ctx, s)
	}
	if m, ok := errors.AsType[Mistake](err); ok {
		return wrong(m.Field, m.Text), nil
	}
	if why := cmp.Or(refusal(s.Subject, err), f.Failed); err != nil && why != "" {
		b.Log.Warn("form not taken", "form", i.View.CallbackID, "error", err)
		return wrong(f.Field, why), nil
	}
	if err == nil && queued != nil {
		b.lanes.Wake(queued.lane())
	}
	return nil, err
}

type place struct {
	Channel     string `json:"channel"`
	Thread      string `json:"thread"`
	Source      string `json:"source"`
	Run         string `json:"run,omitempty"`
	Call        string `json:"call,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

func placeOf(c Click) place {
	thread, source, _ := strings.Cut(c.Value, ":")
	return place{Channel: c.Channel, Thread: thread, Source: source}
}

func (p place) metadata() string {
	raw, _ := json.Marshal(p)
	return string(raw)
}

const valueOf = "value"

func (s Submission) text(field string) string { return s.Values[field][valueOf].Value }

func (s Submission) chosen(field string) string { return s.Values[field][valueOf].Selected.Value }

func (s Submission) checked(field, option string) bool {
	for _, c := range s.Values[field][valueOf].Checked {
		if c.Value == option {
			return true
		}
	}
	return false
}

func wrong(field, text string) any {
	return map[string]any{"response_action": "errors", "errors": map[string]string{field: render.Head(text, 500)}}
}

func refusal(s access.Subject, err error) string {
	if direct := refusedDirect(s, err); direct != "" {
		return direct
	}
	if invalid, ok := errors.AsType[*settings.Invalid](err); ok {
		return invalid.Text
	}
	if conflict, ok := errors.AsType[*settings.Conflict](err); ok {
		return conflict.Text
	}
	switch {
	case access.SharedUnconfirmed(err):
		return sharedNote
	case access.NotFullMember(err):
		return membersOnly
	case access.IsDenied(err), errors.Is(err, db.ErrNotFound):
		return noticeRefused
	}
	return ""
}

func modal(callback, title, submit string, at place, blocks ...any) render.Block {
	return render.Block{
		"type": "modal", "callback_id": callback, "private_metadata": at.metadata(), "title": render.Plain(title),
		"submit": render.Plain(submit), "close": render.Plain("Cancel"), "blocks": blocks,
	}
}

type field struct {
	id, label, hint string
	optional        bool
	element         render.Block
}

func (f field) block() render.Block {
	f.element["action_id"] = valueOf
	out := render.Block{"type": "input", "block_id": f.id, "label": render.Plain(f.label), "optional": f.optional, "element": f.element}
	if f.hint != "" {
		out["hint"] = render.Plain(f.hint)
	}
	return out
}

func box(text string) render.Block {
	out := render.Block{"type": "plain_text_input", "multiline": true, "max_length": boxHolds}
	if strings.TrimSpace(text) != "" {
		out["initial_value"] = text
	}
	return out
}

const (
	boxHolds = 3000
	lateForm = "Could not open the form in time; try the button again."
	badForm  = "Slack refused the form. Nothing was changed; please report this to the people who run me."
)

func (b *Bot) open(c Click, form func(ctx context.Context) (any, error)) (Then, error) {
	return b.openOr(c, form, func(err error) string {
		if notice := refusal(c.Subject, err); notice != "" {
			return notice
		}
		if access.PostRefused(err) && !strings.Contains(slacktransport.Code(err), "trigger") {
			return badForm
		}
		return lateForm
	})
}

func (b *Bot) openOr(c Click, form func(ctx context.Context) (any, error), otherwise func(err error) string) (Then, error) {
	return Then{Do: func(ctx context.Context) {
		view, err := form(ctx)
		if err == nil {
			err = b.Guard.Open(ctx, c.Subject, c.Trigger, view)
		}
		if err == nil {
			return
		}
		b.Log.Warn("form not opened", "action", c.Action, "error", err)
		if err := b.Guard.Tell(ctx, c.Subject, otherwise(err)); err != nil {
			b.Log.Warn("private note not sent", "action", c.Action, "error", err)
		}
	}}, nil
}
