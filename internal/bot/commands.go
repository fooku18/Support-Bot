package bot

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/render"
	"lumi/internal/settings"
)

type Command struct {
	Name    string
	Args    string
	Short   string
	Long    string
	Thread  bool
	Members bool
	Direct  bool
	Do      func(ctx context.Context, c Call) (Work, error)
}

type Call struct {
	access.Subject
	Key   string
	Bot   string
	Text  string
	Files bool
}

var errUsage = errors.New("the text of the command does not fit")

const (
	membersOnly = "Only full members of this workspace can change my settings and memory here. Mention me with your question as usual."
	notInDirect = "This command doesn’t work in direct messages. Use it in a channel."
	usageEnd    = "Memory is saved only by these explicit commands. Changes count from the next request. Deletion does not erase Slack history, earlier runs or backups."
)

func (b *Bot) OnCommand(c Command) { b.commands = append(b.commands, c) }

func (b *Bot) addCommands() {
	b.addHelp()
	b.addConfig()
	b.addThreadCommands()
	b.addFork()
	b.addFeedback()
	b.addMemory()
}

var (
	oneWord  = regexp.MustCompile(`(?is)^!([a-z]+)(?:$|(?:\r\n|[ \t\n])(.*)$)`)
	twoWords = regexp.MustCompile(`(?is)^!([a-z]+)\s+([a-z]+)(?:$|(?:\r\n|[ \t\n])(.*)$)`)
)

func (b *Bot) find(line string) (c Command, text string, found bool) {
	named := func(name string) bool {
		for _, one := range b.commands {
			if one.Name == strings.ToLower(name) {
				c = one
				return true
			}
		}
		return false
	}
	if m := twoWords.FindStringSubmatch(line); m != nil && named(m[1]+" "+m[2]) {
		return c, m[3], true
	}
	if m := oneWord.FindStringSubmatch(line); m != nil && named(m[1]) {
		return c, m[2], true
	}
	return Command{}, "", false
}

func (b *Bot) command(ctx context.Context, m message) (Work, error) {
	c, text, found := b.find(m.command)
	if m.Direct() && (!found || !c.Direct) {
		return tells(notInDirect), nil
	}
	if !found || (c.Args == "" && strings.TrimSpace(text) != "") {
		return tells(b.usageIn(m.Subject)), nil
	}
	if c.Members {
		if err := b.Guard.FullMember(ctx, m.Subject); access.IsDenied(err) {
			return tells(membersOnly), nil
		} else if err != nil {
			return nil, err
		}
	}
	b.Log.Info("command", "event", m.key, "command", c.Name)
	do, err := c.Do(ctx, Call{Subject: m.Subject, Key: m.key, Bot: m.bot, Text: text, Files: m.files > 0})
	if errors.Is(err, errUsage) {
		return tells(b.usageIn(m.Subject)), nil
	}
	if !access.MayStand(err) && (access.IsDenied(err) || access.PostRefused(err)) {
		b.Log.Warn("command refused", "event", m.key, "command", c.Name, "error", err)
		return tells(noticeRefused), nil
	}
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		then, err := do(ctx, tx)
		if no, ok := errors.AsType[*settings.Invalid](err); ok {
			return says(no.Text)
		}
		return then, err
	}, nil
}

func tells(notice string) Work {
	return func(context.Context, pgx.Tx) (Then, error) { return says(notice) }
}

func answers(r Reply) Work {
	return func(context.Context, pgx.Tx) (Then, error) { return Then{Say: []Reply{r}}, nil }
}

func (b *Bot) usageIn(s access.Subject) string {
	if !s.Direct() {
		return listed(b.commands) + " " + usageEnd
	}
	return listed(slices.DeleteFunc(slices.Clone(b.commands), func(c Command) bool { return !c.Direct }))
}

func listed(commands []Command) string {
	all := make([]string, len(commands))
	for i, c := range commands {
		all[i] = strings.TrimSpace("!" + c.Name + " " + c.Args)
		if c.Long != "" {
			all[i] += " (" + c.Long + ")"
		}
	}
	return render.Escape("Commands: " + strings.Join(all, "; ") + ".")
}

func person(user string) render.Block { return render.Block{"type": "user", "user_id": user} }

func literal(text string) render.Block { return render.Block{"type": "text", "text": text} }

func richText(elements ...any) render.Block {
	return render.Block{"type": "rich_text", "elements": []any{render.Block{"type": "rich_text_section", "elements": elements}}}
}

func confirmation(s access.Subject, after, change string) Reply {
	return Reply{Subject: s.OfThread(), After: after, Text: "<@" + s.User + "> " + render.Escape(change), Blocks: []any{richText(person(s.User), literal(" "+change))}}
}
