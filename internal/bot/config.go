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

func (b *Bot) addConfig() {
	b.OnCommand(Command{Name: "config", Short: "channel settings", Long: "channel settings, including automatic thread replies", Do: b.config})
	b.OnClick(editSettings, b.editSettings)
	b.OnForm(settingsForm, Form{Field: "part1", Members: true, Do: b.saveSettings})
}

type overview struct {
	settings.Channel
	tools []assigned
}

type assigned struct {
	kind, name, ask string
	works           bool
}

func (b *Bot) look(ctx context.Context, team, channel string) (o overview, err error) {
	if o.Channel, err = b.Settings.Channel(ctx, team, channel); err != nil {
		return o, err
	}
	all, err := b.Settings.Assigned(ctx, team, channel)
	for _, a := range all {
		t := assigned{kind: a.Kind, name: a.Kind, works: a.Enabled && a.Problem == ""}
		if i := slices.IndexFunc(b.Kinds, func(k settings.Kind) bool { return k.Name == a.Kind }); i >= 0 {
			t.name, t.ask = a.Called(b.Kinds[i].Title), b.Kinds[i].Ask
		}
		o.tools = append(o.tools, t)
	}
	return o, err
}

func (o overview) named(works bool) []string {
	var out []string
	for _, t := range o.tools {
		if t.works == works {
			out = append(out, t.name)
		}
	}
	return out
}

func (o overview) changesCode() bool {
	return slices.ContainsFunc(o.tools, func(t assigned) bool { return t.kind == "gitlab" })
}

func (b *Bot) page(team, channel, tab string) string {
	if b.PublicURL == "" {
		return ""
	}
	return b.PublicURL + "/workspaces/" + team + "/channels/" + channel + "/" + tab
}

func (b *Bot) channelSettings(team, channel string) string {
	const name = "channel settings"
	if page := b.page(team, channel, "tools"); page != "" {
		return render.Link(page, name)
	}
	return name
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
	above := len(blocks)
	buttons := []render.Button{{Action: editSettings, Text: "Edit settings", Value: c.Thread + ":" + c.Source, Primary: true}}
	full := b.page(c.Team, c.Channel, "settings")
	if full != "" {
		buttons = append(buttons, render.Button{Action: "open_settings", Text: "Open full settings", URL: full})
	}
	blocks = append(blocks, render.Buttons("config", buttons...))
	if full != "" {
		blocks = append(blocks, small("Tools, skills, schedules, webhooks and the budget are in the full settings."))
	}
	reply := Reply{Subject: c.Subject, Text: render.Escape(summary), Blocks: blocks, Private: true}
	ignored, err := b.Settings.IgnoredBots(ctx, c.Team, c.Channel, b.Now().Add(-settings.KeptIgnoredBots))
	if err != nil {
		return nil, err
	}
	if len(ignored) > 0 {
		line := b.ignoredLine(ignored)
		reply.UnsharedText = render.Escape(summary + "\n" + line)
		reply.Unshared = slices.Insert(slices.Clone(blocks), above, any(small(render.Head(line, 2000))))
	}
	return answers(reply), nil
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
	return fmt.Sprintf("%s I answer %s. I use %s and %s%s.", where, settings.AnswersTo(o.AutoReplies, o.NewThreads), tools, with, follow)
}

func (o overview) warning() string {
	switch broken := o.named(false); len(broken) {
	case 0:
		return ""
	case 1:
		return "⚠ 1 tool is not working: " + broken[0]
	default:
		return fmt.Sprintf("⚠ %d tools are not working: %s", len(broken), strings.Join(broken, ", "))
	}
}
