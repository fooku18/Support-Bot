package bot

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/render"
	"lumi/internal/request"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

const (
	forkOutside = "`!fork` works inside a thread: send it in the thread you want to continue from."
	forkUnknown = "I’m not active in this thread; mention me in a new message instead."
	forkFiles   = "`!fork` can’t carry files. Send it without attachments and share the files in the new thread."
	forkEmpty   = "Add what the new thread is about: `<@%s> !fork &lt;prompt&gt;`."
	forkAway    = "Forking to another channel is not supported yet; send `!fork &lt;prompt&gt;` to continue in a new thread here."
	forkUnsure  = "Slack did not confirm the first message of the new thread, so it may still appear in the channel. Nothing runs in it. Send `!fork` again."
	shownPrompt = 500
)

var toChannel = regexp.MustCompile(`^\s*<#([CG][A-Z0-9]+)(?:\|[^<>]*)?>`)

func (b *Bot) addFork() {
	b.OnCommand(Command{Name: "fork", Args: "<prompt>", Long: "in a thread: continue it in a new thread in this channel", Thread: true, Do: b.fork})
}

func (b *Bot) fork(ctx context.Context, c Call) (Work, error) {
	if c.IsBot() {
		return nothing, nil
	}
	hint, err := b.forkHint(ctx, c)
	if err != nil {
		return nil, err
	}
	if hint != "" {
		return tells(hint), nil
	}
	_, begun, err := b.Effects.Recall(ctx, "fork:"+c.Key)
	if err == nil && !begun {
		err = settings.WithinBudget(ctx, b.DB, c.Team, c.Channel)
	}
	if used, over := errors.AsType[*settings.UsedUp](err); over {
		return tells(used.Error()), nil
	}
	if err != nil {
		return nil, err
	}
	slack, err := b.Guard.Slack(ctx, c.Team)
	if err != nil {
		return nil, err
	}
	root, err := b.postRoot(ctx, slack, c)
	if late, ok := errors.AsType[unconfirmed](err); ok && late.mayStand {
		late.notice = forkUnsure
		return nil, late
	}
	if err != nil {
		return nil, err
	}
	done := "Continued in a new thread."
	if link := b.permalink(ctx, slack, c.Channel, root); link != "" {
		done = "Continued in <" + render.Escape(link) + ">."
	}
	start := run.Start{Kind: run.Mention, EventKey: "fork:" + c.Key, Text: slackapi.Bounded(c.Text), InBudget: true,
		Subject: access.Subject{Team: c.Team, Channel: c.Channel, Thread: root, Source: root, User: c.User}}
	if b.Searches != nil {
		b.Searches.GoOn(start.Subject, c.Subject)
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		t, err := run.Lock(ctx, tx, c.Subject)
		if err != nil {
			return Then{}, err
		}
		if t == nil {
			return Then{}, errors.New("the thread to continue is gone")
		}
		conversation, err := t.Fork(ctx, c.Source, start)
		return Then{Wake: []string{conversation}, Say: []Reply{{Subject: c.Subject.OfThread(), After: c.Source, Text: done}}}, err
	}, nil
}

func (b *Bot) forkHint(ctx context.Context, c Call) (string, error) {
	if c.Thread == c.Source {
		return forkOutside, nil
	}
	known := false
	err := b.DB.QueryRow(ctx, "select exists (select 1 from conversations where team_id = $1 and channel_id = $2 and thread_ts = $3)", c.Team, c.Channel, c.Thread).Scan(&known)
	if err != nil {
		return "", err
	}
	to := toChannel.FindStringSubmatch(c.Text)
	switch {
	case !known:
		return forkUnknown, nil
	case c.Files:
		return forkFiles, nil
	case strings.TrimSpace(c.Text) == "":
		return fmt.Sprintf(forkEmpty, c.Bot), nil
	case to != nil && to[1] != c.Channel:
		return forkAway, nil
	}
	return "", nil
}

func (b *Bot) postRoot(ctx context.Context, slack *slackapi.Client, c Call) (string, error) {
	key := "fork:" + c.Key
	return b.once(ctx, key, request.ForkEvent, func(ctx context.Context, m *slackapi.Metadata) (string, error) {
		from := "a thread"
		if link := b.permalink(ctx, slack, c.Channel, c.Source); link != "" {
			from = render.Link(link, from)
		}
		lead := ":twisted_rightwards_arrows: <@" + c.User + "> continued " + from + " here:"
		prompt := strings.TrimSpace(c.Text)
		if short := render.Head(prompt, shownPrompt-1); len(prompt) > len(render.Head(prompt, shownPrompt)) {
			prompt = short + "…"
		}
		return b.Guard.PostNew(ctx, c.Subject, access.Message{Text: lead + "\n" + render.Escape(prompt), Metadata: m,
			Blocks: []any{render.Section(render.Mrkdwn(lead)), render.Section(render.Plain(prompt))}})
	}, func(ctx context.Context) ([]slackapi.Message, bool, error) {
		return slack.History(ctx, c.Channel, c.Source, "", pagesToLook)
	})
}

func (b *Bot) permalink(ctx context.Context, slack *slackapi.Client, channel, ts string) string {
	link, err := slack.Permalink(ctx, channel, ts)
	if err != nil || !strings.HasPrefix(link, "https://") {
		b.Log.Warn("slack gives no link to a message", "channel", channel, "error", err)
		return ""
	}
	return link
}
