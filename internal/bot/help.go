package bot

import (
	"context"
	"slices"
	"strings"

	"lumi/internal/render"
	"lumi/internal/settings"
)

const (
	whatICanDo       = "*What I can do here*\nMention me with a question and I answer in its thread. I can also summarize a thread and chart numbers you share."
	whatICanDoDirect = "*What I can do in direct messages*\nAsk me a question, without a mention, and I answer in its thread. A new message outside a thread starts a new conversation. I only read here: I change no code and schedule nothing."
	directCommands   = "`!help` · in a thread: `!restart`"
	crossPosts       = "Ask me to share a summary in other public channels: name each channel, or describe a set of the channels I am in, and I post it after you press Post on the preview."
)

func (b *Bot) addHelp() {
	b.OnCommand(Command{Name: "help", Direct: true, Do: b.help})
}

func (b *Bot) help(ctx context.Context, c Call) (Work, error) {
	o, err := b.look(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	if c.Direct() {
		return answers(directHelp(c, o)), nil
	}
	intro := whatICanDo
	if o.CrossPost {
		intro += "\n" + crossPosts
	}
	blocks := []any{markup(intro), o.working()}
	var missing []string
	for _, k := range b.Kinds {
		if k.Name != settings.Remote && !slices.ContainsFunc(o.tools, func(t assigned) bool { return t.kind == k.Name && t.works }) {
			missing = append(missing, k.Title)
		}
	}
	if len(missing) > 0 {
		blocks = append(blocks, markup("*Not available here*\n"+strings.Join(escaped(missing), " · ")+"\nAssign a ready connection on the Tools tab in the "+b.channelSettings(c.Team, c.Channel)+"."))
	}
	members, admins, err := b.Settings.ServersOff(ctx, c.Team, c.Channel)
	if err != nil {
		return nil, err
	}
	above := len(blocks)
	blocks = append(blocks, o.examples("What did we decide in this thread?", "Can you chart these numbers?"), render.Context(b.commandLine()))
	reply := Reply{Subject: c.Subject, Text: "What I can do in this channel", Blocks: blocks}
	if len(members)+len(admins) > 0 {
		reply.Unshared = slices.Insert(slices.Clone(blocks), above, any(render.Lists("*In this workspace, off here*", []render.Names{
			{Intro: "Channel members can add (not guests): ", Names: members},
			{Intro: "An admin can add: ", Names: admins},
		}, "Add a server on the Tools tab in the "+b.channelSettings(c.Team, c.Channel)+".")))
	}
	return answers(reply), nil
}

func directHelp(c Call, o overview) Reply {
	blocks := []any{markup(whatICanDoDirect), o.working(), o.examples("Can you summarize this text?", "Can you chart these numbers?"), render.Context(directCommands)}
	return Reply{Subject: c.Subject, Text: "What I can do in direct messages", Blocks: blocks}
}

func (o overview) working() render.Block {
	here := "_None yet._"
	if working := escaped(o.named(true)); len(working) > 0 {
		here = strings.Join(working, " · ")
	}
	return markup("*Tools here*\n" + here)
}

func (o overview) examples(always ...string) render.Block {
	var all []string
	for _, t := range o.tools {
		if t.works && t.ask != "" && !slices.Contains(all, t.ask) {
			all = append(all, t.ask)
		}
	}
	all = append(all, always...)
	return markup("*Try asking*\n• " + strings.Join(escaped(all[:min(len(all), 3)]), "\n• "))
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
