package bot

import (
	"context"
	"slices"
	"strings"

	"lumi/internal/render"
	"lumi/internal/settings"
)

const (
	whatICanDo = "*What I can do here*\nMention me with a question and I answer in its thread. I can also summarize a thread and chart numbers you share."
	crossPosts = "Ask me to share a summary in another public channel: pick the channel with #, and I post it after you press Post on the preview."
)

func (b *Bot) addHelp() {
	b.OnCommand(Command{Name: "help", Do: b.help})
}

func (b *Bot) help(ctx context.Context, c Call) (Work, error) {
	o, err := b.look(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	intro := whatICanDo
	if o.CrossPost {
		intro += "\n" + crossPosts
	}
	working := escaped(o.named(true))
	here := "_None yet._"
	if len(working) > 0 {
		here = strings.Join(working, " · ")
	}
	blocks := []any{markup(intro), markup("*Tools here*\n" + here)}
	var missing []string
	for _, k := range b.Kinds {
		if k.Name != settings.Remote && !slices.ContainsFunc(o.tools, func(t Tool) bool { return t.Kind == k.Name && t.Works }) {
			missing = append(missing, k.Title)
		}
	}
	if len(missing) > 0 {
		where := "channel settings"
		if page := b.page(o.Channel, "tools"); page != "" {
			where = render.Link(page, where)
		}
		blocks = append(blocks, markup("*Not available here*\n"+strings.Join(escaped(missing), " · ")+"\nAssign a ready connection on the Tools tab in the "+where+"."))
	}
	var examples []string
	for _, t := range o.tools {
		if t.Works && t.Ask != "" && !slices.Contains(examples, t.Ask) {
			examples = append(examples, t.Ask)
		}
	}
	examples = append(examples, "What did we decide in this thread?", "Can you chart these numbers?")
	blocks = append(blocks, markup("*Try asking*\n• "+strings.Join(escaped(examples[:min(len(examples), 3)]), "\n• ")), render.Context(b.commandLine()))
	return answers(Reply{Subject: c.Subject, Text: "What I can do in this channel", Blocks: blocks}), nil
}

func markup(text string) render.Block { return render.Section(render.Mrkdwn(render.Head(text, 3000))) }

func escaped(texts []string) []string {
	out := make([]string, len(texts))
	for i, t := range texts {
		out[i] = render.Escape(t)
	}
	return out
}

func (b *Bot) commandLine() string {
	var anywhere, inThreads []string
	for _, c := range b.commands {
		one := "`!" + c.Name
		if c.Thread {
			inThreads = append(inThreads, one+strings.TrimSuffix(" "+render.Escape(c.Args), " ")+"`")
		} else if c.Short != "" {
			anywhere = append(anywhere, one+"` "+c.Short)
		}
	}
	return strings.Join(anywhere, " · ") + " · in a thread: " + strings.Join(inThreads, " ")
}
