package bot

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/render"
	"lumi/internal/settings"
)

const (
	editSettings = "edit_settings"
	settingsForm = "channel_settings"
	standard     = "default"
	followUps    = "follow_ups"
	newThreads   = "new_threads"
)

func (b *Bot) editSettings(_ context.Context, _ pgx.Tx, c Click) (Then, error) {
	return b.open(c, func(ctx context.Context) (any, error) {
		if err := b.Guard.FullMember(ctx, c.Subject); err != nil {
			return nil, err
		}
		return b.settingsView(ctx, c)
	})
}

func (b *Bot) settingsView(ctx context.Context, c Click) (any, error) {
	now, err := b.Settings.Choices(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	workspace, err := b.Settings.Workspace(ctx, c.Team)
	if err != nil {
		return nil, err
	}
	o, err := b.look(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	at := placeOf(c)
	at.Fingerprint = now.Fingerprint()
	where := "this channel"
	if o.Name != "" {
		where = "#" + o.Name
	}
	first := render.Head(now.Instructions, boxHolds)
	blocks := []any{
		small("Applies to later requests in " + where + "."),
		field{id: "replies", label: "When I answer", hint: "I always answer when mentioned.", optional: true, element: whenBoxes(now)}.block(),
		field{id: "model", label: "Model", hint: "Counts from the next request, also in threads that exist.",
			element: b.modelMenu("Workspace default", workspace.Model, now.Model)}.block(),
	}
	if o.changesCode() {
		blocks = append(blocks, b.codingBlock(workspace.Defaults, now.Defaults))
	}
	blocks = append(blocks,
		field{id: "effort", label: "Effort", hint: "Applies to every model. More effort answers slower and costs more.",
			element: menu("Workspace default ("+cmp.Or(workspace.Effort, "provider default")+")", now.Effort, settings.Efforts, func(e string) string { return e })}.block(),
		field{id: "part1", label: "Instructions", optional: true, element: box(first),
			hint: "What I should know or do in this channel. I read the workspace instructions first, then these."}.block(),
		field{id: "part2", label: "Instructions, continued", optional: true, element: box(now.Instructions[len(first):]),
			hint: "Only for text beyond 3,000 characters (Slack's limit per box). Joined directly to the box above, 4,000 in total."}.block(),
	)
	return modal(settingsForm, "Channel settings", "Save", at, blocks...), nil
}

func whenBoxes(c settings.Choices) render.Block {
	option := func(value, text, more string) any {
		return render.Block{"value": value, "text": render.Plain(text), "description": render.Plain(more)}
	}
	options := []any{
		option(followUps, "Follow-ups in a thread where I was mentioned", "I answer clear follow-ups without a mention, not during discussion."),
		option(newThreads, "New top-level messages in the channel", "For alert channels: every new message starts an answer without a mention."),
	}
	var checked []any
	if c.AutoReplies {
		checked = append(checked, options[0])
	}
	if c.NewThreads {
		checked = append(checked, options[1])
	}
	out := render.Block{"type": "checkboxes", "options": options}
	if len(checked) > 0 {
		out["initial_options"] = checked
	}
	return out
}

func menu(inherited, chosen string, values []string, name func(string) string) render.Block {
	option := func(value, text string) render.Block {
		if short := render.Head(text, 74); short != text {
			text = short + "…"
		}
		return render.Block{"value": value, "text": render.Plain(text)}
	}
	options := []any{option(standard, inherited)}
	initial := options[0]
	for _, v := range values {
		options = append(options, option(v, name(v)))
		if v == chosen {
			initial = options[len(options)-1]
		}
	}
	if chosen != "" && !slices.Contains(values, chosen) {
		initial = option(chosen, name(chosen)+" (unavailable)")
		options = append(options, initial)
	}
	return render.Block{"type": "static_select", "options": options, "initial_option": initial}
}

func (b *Bot) modelMenu(inherits, inherited, chosen string) render.Block {
	var keys []string
	for _, m := range b.Models.All() {
		keys = append(keys, m.Key)
	}
	return menu(inherits+" ("+b.modelName(inherited)+")", chosen, keys, b.modelName)
}

func (b *Bot) modelName(key string) string {
	if m := b.Models.Model(key); key == "" || m.Key == key {
		return m.Name()
	}
	return key
}

func (b *Bot) codingBlock(workspace, channel settings.Defaults) any {
	answers := cmp.Or(channel.Model, workspace.Model)
	planning := cmp.Or(channel.PlanningModel, workspace.PlanningModel, channel.CodingModel, workspace.CodingModel, answers)
	coding := cmp.Or(channel.CodingModel, workspace.CodingModel, channel.PlanningModel, workspace.PlanningModel, answers)
	if channel.PlanningModel == channel.CodingModel && (channel.CodingModel != "" || planning == coding) {
		inherited := cmp.Or(workspace.CodingModel, workspace.PlanningModel, answers)
		return field{id: "coding", label: "Coding model", hint: "Plans and carries out code changes.", element: b.modelMenu("Default", inherited, channel.CodingModel)}.block()
	}
	return render.Section(render.Plain(fmt.Sprintf("Coding model: %s plans and %s carries out code changes. They are set separately in the full settings.", b.modelName(planning), b.modelName(coding))))
}

func (b *Bot) saveSettings(ctx context.Context, s Submission) (any, error) {
	at, who, err := s.place()
	if err != nil {
		return nil, err
	}
	if err := b.mayChange(ctx, who); err != nil {
		if no := refusal(err); no != "" {
			return wrong("part1", no), nil
		}
		return nil, err
	}
	pick := func(field string) string {
		if value := s.chosen(field); value != standard {
			return value
		}
		return ""
	}
	edit := func(c *settings.Choices) {
		c.AutoReplies, c.NewThreads = s.checked("replies", followUps), s.checked("replies", newThreads)
		c.Model, c.Effort = pick("model"), pick("effort")
		if _, asked := s.Values["coding"]; asked {
			c.PlanningModel, c.CodingModel = pick("coding"), pick("coding")
		}
		c.Instructions = s.text("part1") + s.text("part2")
	}
	changed, err := b.Settings.SaveChoices(ctx, "slack:"+s.Team+"/"+s.User, s.Team, at.Channel, at.Fingerprint, edit, func(ctx context.Context, tx pgx.Tx, was, now settings.Choices) error {
		return confirmation(who, at.Source, "changed this channel's settings.\n"+b.changes(was, now)).queue(ctx, tx)
	})
	if no := refusal(err); no != "" {
		return wrong("part1", no), nil
	}
	if changed {
		b.lanes.Wake(Reply{Subject: who}.lane())
	}
	return nil, err
}

func (b *Bot) changes(was, now settings.Choices) string {
	var out []string
	from := func(what, before, after string, name func(string) string) {
		if before != after {
			show := func(v string) string {
				if v == "" {
					return "default"
				}
				return name(v)
			}
			out = append(out, what+": "+show(before)+" → "+show(after))
		}
	}
	if was.AutoReplies != now.AutoReplies || was.NewThreads != now.NewThreads {
		out = append(out, "When I answer: "+settings.AnswersTo(now.AutoReplies, now.NewThreads))
	}
	from("Model", was.Model, now.Model, b.modelName)
	from("Coding model", cmp.Or(was.CodingModel, was.PlanningModel), cmp.Or(now.CodingModel, now.PlanningModel), b.modelName)
	from("Effort", was.Effort, now.Effort, func(e string) string { return e })
	if was.Instructions != now.Instructions {
		how := "removed"
		if n := utf8.RuneCountInString(now.Instructions); n > 0 {
			how = "edited"
			if was.Instructions == "" {
				how = "set"
			}
			how += " (" + thousands(n) + " characters)"
		}
		out = append(out, "Instructions: "+how)
	}
	return strings.Join(out, "\n")
}

func thousands(n int) string {
	if n < 1000 {
		return fmt.Sprint(n)
	}
	return fmt.Sprintf("%d,%03d", n/1000, n%1000)
}
