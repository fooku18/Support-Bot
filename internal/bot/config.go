package bot

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"

	"lumi/internal/render"
	"lumi/internal/settings"
)

type Section func(ctx context.Context, c settings.Channel) (Part, error)

type Part struct {
	Line    string
	Warning string
	Tools   []Tool
}

type Tool struct {
	Kind  string
	Name  string
	Ask   string
	Works bool
}

func (b *Bot) OnConfig(s Section) { b.sections = append(b.sections, s) }

func (b *Bot) addConfig() {
	b.OnConfig(b.connections)
	b.OnCommand(Command{Name: "config", Short: "channel settings", Long: "channel settings, including automatic thread replies", Do: b.config})
	b.OnClick(editSettings, b.editSettings)
	b.OnForm(settingsForm, b.saveSettings)
}

func (b *Bot) connections(ctx context.Context, c settings.Channel) (Part, error) {
	assigned, err := b.Settings.Assigned(ctx, c.TeamID, c.ChannelID)
	var p Part
	for _, a := range assigned {
		t := Tool{Kind: a.Kind, Name: a.Kind, Works: a.Enabled && a.Problem == ""}
		if i := slices.IndexFunc(b.Kinds, func(k settings.Kind) bool { return k.Name == a.Kind }); i >= 0 {
			t.Name, t.Ask = a.Called(b.Kinds[i].Title), b.Kinds[i].Ask
		}
		p.Tools = append(p.Tools, t)
	}
	return p, err
}

type overview struct {
	settings.Channel
	tools    []Tool
	lines    []string
	warnings []string
}

func (b *Bot) look(ctx context.Context, team, channel string) (o overview, err error) {
	if o.Channel, err = b.Settings.Channel(ctx, team, channel); err != nil {
		return o, err
	}
	for _, s := range b.sections {
		p, err := s(ctx, o.Channel)
		if err != nil {
			return o, err
		}
		o.tools = append(o.tools, p.Tools...)
		if p.Line != "" {
			o.lines = append(o.lines, p.Line)
		}
		if p.Warning != "" {
			o.warnings = append(o.warnings, p.Warning)
		}
	}
	return o, nil
}

func (o overview) named(works bool) []string {
	var out []string
	for _, t := range o.tools {
		if t.Works == works {
			out = append(out, t.Name)
		}
	}
	return out
}

func (o overview) changesCode() bool {
	return slices.ContainsFunc(o.tools, func(t Tool) bool { return t.Kind == "gitlab" })
}

func (b *Bot) page(o settings.Channel, tab string) string {
	if b.PublicURL == "" {
		return ""
	}
	return strings.TrimSuffix(b.PublicURL, "/") + "/workspaces/" + o.TeamID + "/channels/" + o.ChannelID + "/" + tab
}

func (b *Bot) config(ctx context.Context, c Call) (Work, error) {
	o, err := b.look(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	summary := b.summary(o)
	blocks := []any{render.Section(render.Plain(render.Head(summary, 3000)))}
	if warning := o.warning(); warning != "" {
		summary += "\n" + warning
		blocks = append(blocks, small(render.Head(warning, 2000)))
	}
	buttons := []render.Button{{Action: editSettings, Text: "Edit settings", Value: c.Thread + ":" + c.Source, Primary: true}}
	full := b.page(o.Channel, "settings")
	if full != "" {
		buttons = append(buttons, render.Button{Action: "open_settings", Text: "Open full settings", URL: full})
	}
	blocks = append(blocks, render.Buttons("config", buttons...))
	if full != "" {
		blocks = append(blocks, small("Tools, skills, schedules, webhooks and the budget are in the full settings."))
	}
	return answers(Reply{Subject: c.Subject, Text: render.Escape(summary), Blocks: blocks, Private: true}), nil
}

func small(text string) render.Block {
	return render.Block{"type": "context", "elements": []any{render.Plain(text)}}
}

func (b *Bot) summary(o overview) string {
	where := "Here"
	if o.Name != "" {
		where = "In #" + o.Name
	}
	tools := fmt.Sprintf("%d tools", len(o.tools))
	switch len(o.tools) {
	case 0:
		tools = "no tools"
	case 1:
		tools = "1 tool"
	}
	model := b.Models.Model(o.Model)
	with := model.Name()
	if o.Effort != "" {
		with += " at " + o.Effort + " effort"
	}
	if key := cmp.Or(o.CodingModel, o.PlanningModel); key != "" && o.changesCode() {
		if coding := b.Models.Model(key); coding.Key != model.Key {
			with += ", with " + coding.Name() + " for code changes"
		}
	}
	follow := ""
	if o.Instructions != "" {
		follow = ", and follow this channel's own instructions"
	} else if o.WorkspaceInstructions != "" {
		follow = ", and follow the workspace instructions"
	}
	first := fmt.Sprintf("%s I answer %s. I use %s and %s%s.", where, whenIAnswer(o.AutoReplies, o.NewThreads), tools, with, follow)
	return strings.Join(append([]string{first}, o.lines...), "\n")
}

func (o overview) warning() string {
	all := slices.Clone(o.warnings)
	if broken := o.named(false); len(broken) == 1 {
		all = append(all, "1 tool is not working: "+broken[0])
	} else if len(broken) > 1 {
		all = append(all, fmt.Sprintf("%d tools are not working: %s", len(broken), strings.Join(broken, ", ")))
	}
	if len(all) == 0 {
		return ""
	}
	return "⚠ " + strings.Join(all, "\n⚠ ")
}

func whenIAnswer(followUps, newThreads bool) string {
	when := []string{"mentions"}
	if followUps {
		when = append(when, "follow-ups")
	}
	if newThreads {
		when = append(when, "new top-level messages")
	}
	last := len(when) - 1
	if last == 0 {
		return when[0]
	}
	return strings.Join(when[:last], ", ") + " and " + when[last]
}
